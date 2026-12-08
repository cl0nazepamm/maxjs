// Kane & Lynch 2 level data for the K&L2 camcorder mode (kl2.js).
//
// Reads the per-level folders written by kl2-postfx's tools/k2pf.py:
//
//   <root>/<LEVEL>/postfilter.json          camcorder profile + post-filter sets
//   <root>/<LEVEL>/set_<id>_luts.png        256 x 12 RGBA, the engine's 12 grade LUTs for one set
//   <root>/<LEVEL>/set_<id>_depthblur.png   256 x 1 grey depth-blend curve (optional)
//
// The grade data is extracted from the game and is NOT shipped with this
// package: host the levels folder yourself and point loadKl2Level at it.
//
// No three.js here, so the loader runs (and is testable) in plain Node. PNGs
// are decoded by hand, not through a canvas: the LUTs must arrive bit-exact,
// with no colour management or premultiplication in the way.

export const KL2_LUT_SIZE = 256;

// LUT rows the composite pass samples (kl2.exe sub_6086C0 packing, one set at
// weight 1): rows 0-2 = group 0, the near grade (texRed / texGreen / texBlue),
// rows 3-5 = group 1, the far grade (texRedDepth / ...). Rows 6-11 (groups 2-3)
// are built by the engine but never read by the composite.
export const KL2_GRADE_ROWS = 6;

// ---------------------------------------------------------------------------
// minimal PNG decoder: 8-bit grey / grey+alpha / RGB / RGBA, non-interlaced
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

async function inflateZlib(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Returns { width, height, data: Uint8Array RGBA }. Grey expands to RGB with
// alpha 255, exactly what D3D9 samples from an L8 / A8R8G8B8 upload.
export async function decodeKl2Png(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("not a PNG file");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const length = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      const bitDepth = data[8];
      const colorType = data[9];
      const interlace = data[12];
      channels = PNG_CHANNELS[colorType] ?? 0;
      if (bitDepth !== 8 || channels === 0 || interlace !== 0) {
        throw new Error(`unsupported PNG (bit depth ${bitDepth}, colour type ${colorType}, interlace ${interlace})`);
      }
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + length;
  }
  if (!width || !height || idat.length === 0) throw new Error("PNG has no image data");

  const packed = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const chunk of idat) {
    packed.set(chunk, off);
    off += chunk.length;
  }
  const raw = await inflateZlib(packed);

  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error("PNG image data is truncated");
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? px[dst + x - channels] : 0;
      const b = y > 0 ? px[dst - stride + x] : 0;
      const c = x >= channels && y > 0 ? px[dst - stride + x - channels] : 0;
      let v = raw[src + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      px[dst + x] = v & 0xff;
    }
  }

  const data = new Uint8Array(width * height * 4);
  for (let i = 0, n = width * height; i < n; i += 1) {
    const s = i * channels;
    const d = i * 4;
    if (channels <= 2) {
      data[d] = data[d + 1] = data[d + 2] = px[s];
      data[d + 3] = channels === 2 ? px[s + 1] : 255;
    } else {
      data[d] = px[s];
      data[d + 1] = px[s + 1];
      data[d + 2] = px[s + 2];
      data[d + 3] = channels === 4 ? px[s + 3] : 255;
    }
  }
  return { width, height, data };
}

// ---------------------------------------------------------------------------
// grades
// ---------------------------------------------------------------------------

// The neutral grade: texRed(r) = (r,0,0), texGreen(g) = (0,g,0),
// texBlue(b) = (0,0,b) in both groups, depth curve 0 (near only). Same as the
// previewer's MakeIdentityGrade.
export function makeIdentityKl2Grade() {
  const luts = new Uint8Array(KL2_LUT_SIZE * KL2_GRADE_ROWS * 4);
  for (let row = 0; row < KL2_GRADE_ROWS; row += 1) {
    const channel = row % 3;
    for (let i = 0; i < KL2_LUT_SIZE; i += 1) {
      const o = (row * KL2_LUT_SIZE + i) * 4;
      luts[o + channel] = i;
      luts[o + 3] = 255;
    }
  }
  return { name: "identity", luts, depthBlur: new Uint8Array(KL2_LUT_SIZE) };
}

// Build a grade from decoded set_<id>_luts.png (256 x 12, or at least 6 rows)
// and optional set_<id>_depthblur.png (256 x 1) images.
export function kl2GradeFromImages(lutsImage, depthImage = null, name = "") {
  if (!lutsImage || lutsImage.width !== KL2_LUT_SIZE || lutsImage.height < KL2_GRADE_ROWS) {
    throw new Error(`K&L2 grade LUTs must be ${KL2_LUT_SIZE} x >= ${KL2_GRADE_ROWS}`);
  }
  const luts = lutsImage.data.slice(0, KL2_LUT_SIZE * KL2_GRADE_ROWS * 4);
  const depthBlur = new Uint8Array(KL2_LUT_SIZE);
  if (depthImage) {
    if (depthImage.width !== KL2_LUT_SIZE) throw new Error(`K&L2 depth curve must be ${KL2_LUT_SIZE} wide`);
    for (let i = 0; i < KL2_LUT_SIZE; i += 1) depthBlur[i] = depthImage.data[i * 4];
  }
  return { name, luts, depthBlur };
}

// ---------------------------------------------------------------------------
// levels
// ---------------------------------------------------------------------------

function joinUrl(base, ...parts) {
  const head = String(base).replace(/\/+$/, "");
  return [head, ...parts.map((p) => encodeURIComponent(p))].join("/");
}

async function fetchOk(fetchFn, url) {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

async function fetchPng(fetchFn, url) {
  return decodeKl2Png(new Uint8Array(await (await fetchOk(fetchFn, url)).arrayBuffer()));
}

// Load one level from a kl2-postfx levels folder served at `root`.
//   set: index into the level's post-filter sets. Negative counts from the
//        end; the default -1 is the level's own grade (the first 10 sets are
//        the global effect sets every level shares).
// Returns { name, profile, sets, set, setId, grade }. `profile` is the
// camcorder profile p[12..20] (null if the level has none); `grade` is null
// for levels without post-filter sets (L00_Intro, kaneandlynch).
export async function loadKl2Level(root, level, { set = -1, fetch: fetchFn = globalThis.fetch } = {}) {
  if (typeof fetchFn !== "function") throw new Error("loadKl2Level needs fetch()");
  const dir = joinUrl(root, level);
  const json = await (await fetchOk(fetchFn, `${dir}/postfilter.json`)).json();
  const profile = json.cheapcam_profiles?.[0]?.profile_12_20 ?? null;
  const sets = (json.postfilter_sets || []).map((s) => s.buffer);

  let index = -1;
  let setId = null;
  let grade = null;
  if (sets.length > 0) {
    index = Number.isInteger(set) ? set : -1;
    if (index < 0) index += sets.length;
    index = Math.min(Math.max(index, 0), sets.length - 1);
    setId = sets[index];
    const luts = await fetchPng(fetchFn, `${dir}/set_${setId}_luts.png`);
    // sets without a depth palette ship no depth curve: near grade only
    let depth = null;
    try {
      depth = await fetchPng(fetchFn, `${dir}/set_${setId}_depthblur.png`);
    } catch {
      depth = null;
    }
    grade = kl2GradeFromImages(luts, depth, `${level} set ${setId}`);
  }

  return { name: json.level || level, profile, sets, set: index, setId, grade };
}
