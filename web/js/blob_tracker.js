// blob_tracker.js - the Clone blob tracker (Post FX panel): finds bright (or
// dark) regions of the final frame on a 64x64 grid and keeps them as stable,
// smoothed boxes for the overlay and getBlobs().
//
// WebGPU: the frame is reduced on the GPU and read back asynchronously, so the
// tracker never stalls the GPU. Right after the frame is drawn (same task) the
// canvas texture is copied, a compute pass averages it into 64x64 cells
// (luma and red per cell), and 32 KB go to a mapAsync staging ring; the result
// is labelled a frame or two later. No full-frame readback, no CPU wait.
//
// WebGL (classic snapshot, TSL_GL): the old path, drawImage into a 64x64 2D
// canvas and getImageData. That one does block until the GPU finishes.
//
// Labelling: separable box blur (fractional radius), threshold, two-pass
// union-find CCL into preallocated typed arrays. Same rules as before: area,
// bbox and size filters, largest first.

const GRID_W = 64;
const GRID_H = 64;
const CELLS = GRID_W * GRID_H;
const CELL_BYTES = 8;                 // vec2<f32>: luma, red
const READBACK_BYTES = CELLS * CELL_BYTES;
const RING = 3;                       // staging buffers in flight
const MATCH_DIST = 0.3;               // max centroid distance to match (normalized)
const FADE_FRAMES = 8;                // analyses before an unmatched blob disappears

const REDUCE_WGSL = /* wgsl */`
const OUT_W : u32 = ${GRID_W}u;
const OUT_H : u32 = ${GRID_H}u;
@group(0) @binding(0) var src : texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst : array<vec2<f32>>;
var<workgroup> acc : array<vec2<f32>, 64>;

// One workgroup per output cell: 64 threads stride over the cell's texels,
// then a shared-memory tree sum. Box average of display values, clamped to
// 0..1 like the 8-bit readback it replaces.
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg : vec3<u32>, @builtin(local_invocation_index) li : u32) {
    let size = textureDimensions(src);
    let x0 = wg.x * size.x / OUT_W;
    let x1 = max((wg.x + 1u) * size.x / OUT_W, x0 + 1u);
    let y0 = wg.y * size.y / OUT_H;
    let y1 = max((wg.y + 1u) * size.y / OUT_H, y0 + 1u);
    let cw = x1 - x0;
    let n = cw * (y1 - y0);
    var s = vec2<f32>(0.0);
    for (var i = li; i < n; i = i + 64u) {
        let c = clamp(textureLoad(src, vec2<u32>(x0 + i % cw, y0 + i / cw), 0).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
        s = s + vec2<f32>(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)), c.r);
    }
    acc[li] = s;
    workgroupBarrier();
    for (var k = 32u; k > 0u; k = k >> 1u) {
        if (li < k) { acc[li] = acc[li] + acc[li + k]; }
        workgroupBarrier();
    }
    if (li == 0u) { dst[wg.y * OUT_W + wg.x] = acc[0] / f32(n); }
}
`;

export function createBlobTracker({ renderer, getOptions }) {
    // ── labelling buffers (allocated once) ──
    const field = new Float32Array(CELLS);
    const blurLo = new Float32Array(CELLS);
    const blurHi = new Float32Array(CELLS);
    const blurTmp = new Float32Array(CELLS);
    const binary = new Uint8Array(CELLS);
    const labels = new Int32Array(CELLS);
    const parent = new Int32Array(CELLS);
    const rootStamp = new Int32Array(CELLS);
    const rootOrder = new Int32Array(CELLS);
    const bMinX = new Int32Array(CELLS), bMinY = new Int32Array(CELLS);
    const bMaxX = new Int32Array(CELLS), bMaxY = new Int32Array(CELLS);
    const bArea = new Int32Array(CELLS), bSumX = new Int32Array(CELLS), bSumY = new Int32Array(CELLS);
    let stampEpoch = 0;

    let stableBlobs = [];
    let lastBlobs = [];
    let nextStableId = 0;
    let version = 0;          // bumps whenever lastBlobs changes
    let generation = 0;       // bumps on reset: in-flight GPU results from before are dropped
    let disposed = false;

    const stats = { path: 'none', analyses: 0, dropped: 0, labelMs: 0, gpuError: null };

    // ── field → blobs ──
    function boxBlur1D(src, dst, r) {
        const w = GRID_W, h = GRID_H;
        if (r <= 0) { if (dst !== src) dst.set(src); return; }
        const kern = 2 * r + 1;
        for (let y = 0; y < h; y++) {
            const row = y * w;
            let sum = 0;
            for (let x = 0; x < Math.min(r, w); x++) sum += src[row + x];
            for (let x = 0; x < w; x++) {
                if (x + r < w) sum += src[row + x + r];
                if (x - r - 1 >= 0) sum -= src[row + x - r - 1];
                blurTmp[row + x] = sum / kern;
            }
        }
        for (let x = 0; x < w; x++) {
            let sum = 0;
            for (let y = 0; y < Math.min(r, h); y++) sum += blurTmp[y * w + x];
            for (let y = 0; y < h; y++) {
                if (y + r < h) sum += blurTmp[(y + r) * w + x];
                if (y - r - 1 >= 0) sum -= blurTmp[(y - r - 1) * w + x];
                dst[y * w + x] = sum / kern;
            }
        }
    }

    function find(x) {
        while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
        return x;
    }

    function label(opts) {
        const w = GRID_W, h = GRID_H;
        const rad = Math.max(0, Math.min(Number(opts.blurRadius) || 0, 16));
        if (rad > 0) {
            const lo = Math.floor(rad), hi = Math.ceil(rad), frac = rad - lo;
            if (frac < 0.001 || lo === hi) {
                boxBlur1D(field, field, lo);
            } else {
                boxBlur1D(field, blurLo, lo);
                boxBlur1D(field, blurHi, hi);
                for (let i = 0; i < CELLS; i++) field[i] = blurLo[i] + (blurHi[i] - blurLo[i]) * frac;
            }
        }

        const t = opts.threshold;
        if (opts.invert) for (let i = 0; i < CELLS; i++) binary[i] = field[i] < t ? 1 : 0;
        else for (let i = 0; i < CELLS; i++) binary[i] = field[i] > t ? 1 : 0;

        // pass 1: provisional labels, union on up/left conflicts
        let next = 0;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const idx = y * w + x;
                if (!binary[idx]) { labels[idx] = -1; continue; }
                const up = y > 0 ? labels[idx - w] : -1;
                const left = x > 0 ? labels[idx - 1] : -1;
                if (up >= 0 && left >= 0) {
                    labels[idx] = up < left ? up : left;
                    const a = find(up), b = find(left);
                    if (a !== b) { if (a < b) parent[b] = a; else parent[a] = b; }
                } else if (up >= 0) {
                    labels[idx] = up;
                } else if (left >= 0) {
                    labels[idx] = left;
                } else {
                    parent[next] = next;
                    labels[idx] = next++;
                }
            }
        }

        // pass 2: per-root bbox / area / centroid sums, roots in raster order of first appearance
        const epoch = ++stampEpoch;
        let roots = 0;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const l = labels[y * w + x];
                if (l < 0) continue;
                const r = find(l);
                if (rootStamp[r] !== epoch) {
                    rootStamp[r] = epoch;
                    rootOrder[roots++] = r;
                    bMinX[r] = x; bMaxX[r] = x; bMinY[r] = y; bMaxY[r] = y;
                    bArea[r] = 0; bSumX[r] = 0; bSumY[r] = 0;
                }
                if (x < bMinX[r]) bMinX[r] = x;
                if (x > bMaxX[r]) bMaxX[r] = x;
                if (y < bMinY[r]) bMinY[r] = y;
                if (y > bMaxY[r]) bMaxY[r] = y;
                bArea[r]++;
                bSumX[r] += x;
                bSumY[r] += y;
            }
        }

        // filter + normalize to 0-1
        const minAreaPx = (Number(opts.minBlobSize) || 0) * CELLS;
        const result = [];
        for (let k = 0; k < roots; k++) {
            const r = rootOrder[k];
            const area = bArea[r];
            if (area < minAreaPx) continue;
            const bw = (bMaxX[r] - bMinX[r] + 1) / w;
            const bh = (bMaxY[r] - bMinY[r] + 1) / h;
            if (area > CELLS * 0.4) continue;            // too large: background, not a blob
            if (bw > 0.85 || bh > 0.85) continue;
            if (bw * bh > 0.5) continue;
            result.push({
                x: bMinX[r] / w, y: bMinY[r] / h, w: bw, h: bh,
                area: area / CELLS,
                cx: (bSumX[r] / area) / w, cy: (bSumY[r] / area) / h,
                id: result.length,
            });
        }
        return result.sort((a, b) => b.area - a.area);
    }

    function matchAndSmooth(rawBlobs, lerp) {
        const used = new Uint8Array(rawBlobs.length);
        for (const sb of stableBlobs) {
            let bestDist = MATCH_DIST, best = -1;
            for (let i = 0; i < rawBlobs.length; i++) {
                if (used[i]) continue;
                const dx = rawBlobs[i].cx - sb.cx, dy = rawBlobs[i].cy - sb.cy;
                const dist = Math.sqrt(dx * dx + dy * dy);
                if (dist < bestDist) { bestDist = dist; best = i; }
            }
            if (best >= 0) {
                const rb = rawBlobs[best];
                used[best] = 1;
                sb.x += (rb.x - sb.x) * lerp;
                sb.y += (rb.y - sb.y) * lerp;
                sb.w += (rb.w - sb.w) * lerp;
                sb.h += (rb.h - sb.h) * lerp;
                sb.cx += (rb.cx - sb.cx) * lerp;
                sb.cy += (rb.cy - sb.cy) * lerp;
                sb.area += (rb.area - sb.area) * lerp;
                sb.ttl = FADE_FRAMES;
            } else {
                sb.ttl--;
            }
        }
        stableBlobs = stableBlobs.filter((sb) => sb.ttl > 0);
        for (let i = 0; i < rawBlobs.length; i++) {
            if (!used[i]) stableBlobs.push({ ...rawBlobs[i], id: nextStableId++, ttl: FADE_FRAMES });
        }
        const changed = stableBlobs.length > 0 || lastBlobs.length > 0;
        lastBlobs = stableBlobs.map((sb) => ({
            x: sb.x, y: sb.y, w: sb.w, h: sb.h,
            cx: sb.cx, cy: sb.cy, area: sb.area,
            id: sb.id,
            opacity: Math.min(sb.ttl / FADE_FRAMES, 1),
        }));
        if (changed) version++;
    }

    // field is filled; label it and update the stable set
    function consumeField() {
        const t0 = performance.now();
        const opts = getOptions();
        matchAndSmooth(label(opts), opts.smoothing);
        stats.labelMs = +(performance.now() - t0).toFixed(3);
        stats.analyses++;
    }

    // ── GPU path ──
    let gpu = null;          // { device, context, pipeline, outBuf, ring, copyTex, bindGroup, checks }
    let gpuState = 'idle';   // idle | compiling | ready | failed

    function webgpuContext() {
        const backend = renderer?.backend;
        if (!backend?.isWebGPUBackend || !backend.device) return null;
        if (typeof GPUBufferUsage === 'undefined' || typeof GPUMapMode === 'undefined') return null;
        const canvas = renderer.domElement;
        // the backend already owns a 'webgpu' context on this canvas: this returns it, never makes one
        const context = canvas?.getContext?.('webgpu');
        return context ? { device: backend.device, context } : null;
    }

    function startGpu(device, context) {
        gpuState = 'compiling';
        const module = device.createShaderModule({ label: 'maxjs blob reduce', code: REDUCE_WGSL });
        device.createComputePipelineAsync({ label: 'maxjs blob reduce', layout: 'auto', compute: { module, entryPoint: 'main' } })
            .then((pipeline) => {
                if (disposed) return;
                const outBuf = device.createBuffer({ label: 'maxjs blob cells', size: READBACK_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                const ring = [];
                for (let i = 0; i < RING; i++) {
                    ring.push({ buf: device.createBuffer({ label: `maxjs blob readback ${i}`, size: READBACK_BYTES, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), busy: false });
                }
                gpu = { device, context, pipeline, outBuf, ring, copyTex: null, bindGroup: null, checks: 4 };
                gpuState = 'ready';
            })
            .catch((error) => failGpu(error));
    }

    function failGpu(error) {
        if (gpuState === 'failed') return;
        gpuState = 'failed';
        stats.gpuError = String(error?.message ?? error);
        console.warn('[maxjs blob tracker] GPU reduction unavailable, using the 2D canvas readback:', stats.gpuError);
        releaseGpu();
    }

    function releaseGpu() {
        if (!gpu) return;
        try { gpu.copyTex?.destroy(); } catch {}
        try { gpu.outBuf.destroy(); } catch {}
        for (const s of gpu.ring) { try { s.buf.destroy(); } catch {} }
        gpu = null;
    }

    function analyzeGpu(env) {
        if (gpuState === 'idle' || (gpuState === 'ready' && gpu.device !== env.device)) {
            releaseGpu();
            startGpu(env.device, env.context);
            return true;                     // compiling: skip this frame rather than stall
        }
        if (gpuState === 'compiling') return true;
        if (gpuState !== 'ready') return false;

        const slot = gpu.ring.find((s) => !s.busy);
        if (!slot) { stats.dropped++; return true; }

        const { device } = gpu;
        const frame = env.context.getCurrentTexture();
        const w = frame.width, h = frame.height;
        if (!w || !h) return true;
        if (!gpu.copyTex || gpu.copyTex.width !== w || gpu.copyTex.height !== h || gpu.copyTex.format !== frame.format) {
            try { gpu.copyTex?.destroy(); } catch {}
            gpu.copyTex = device.createTexture({
                label: 'maxjs blob frame copy', size: [w, h], format: frame.format,
                usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
            });
            gpu.bindGroup = device.createBindGroup({
                layout: gpu.pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: gpu.copyTex.createView() },
                    { binding: 1, resource: { buffer: gpu.outBuf } },
                ],
            });
        }

        const checking = gpu.checks > 0;
        if (checking) { gpu.checks--; device.pushErrorScope('validation'); }
        const enc = device.createCommandEncoder({ label: 'maxjs blob reduce' });
        enc.copyTextureToTexture({ texture: frame }, { texture: gpu.copyTex }, [w, h]);
        const pass = enc.beginComputePass({ label: 'maxjs blob reduce' });
        pass.setPipeline(gpu.pipeline);
        pass.setBindGroup(0, gpu.bindGroup);
        pass.dispatchWorkgroups(GRID_W, GRID_H);
        pass.end();
        enc.copyBufferToBuffer(gpu.outBuf, 0, slot.buf, 0, READBACK_BYTES);
        device.queue.submit([enc.finish()]);
        if (checking) device.popErrorScope().then((err) => { if (err) failGpu(err); }, () => {});

        slot.busy = true;
        const gen = generation;
        const owner = gpu;
        slot.buf.mapAsync(GPUMapMode.READ).then(() => {
            if (!disposed && gen === generation && owner === gpu) {
                const cells = new Float32Array(slot.buf.getMappedRange());
                const channel = getOptions().source === 'depth' ? 1 : 0;
                for (let i = 0; i < CELLS; i++) field[i] = cells[i * 2 + channel];
                slot.buf.unmap();
                slot.busy = false;
                consumeField();
                return;
            }
            try { slot.buf.unmap(); } catch {}
            slot.busy = false;
        }, () => { slot.busy = false; });
        return true;
    }

    // ── 2D canvas path (WebGL / fallback) ──
    let cpuCtx = null;
    function analyzeCanvas() {
        if (!cpuCtx) {
            try {
                const cvs = typeof OffscreenCanvas !== 'undefined'
                    ? new OffscreenCanvas(GRID_W, GRID_H)
                    : Object.assign(document.createElement('canvas'), { width: GRID_W, height: GRID_H });
                cpuCtx = cvs.getContext('2d', { willReadFrequently: true });
            } catch { return; }
            if (!cpuCtx) return;
        }
        const source = renderer?.domElement;
        if (!source) return;
        cpuCtx.drawImage(source, 0, 0, GRID_W, GRID_H);
        const data = cpuCtx.getImageData(0, 0, GRID_W, GRID_H).data;
        const depth = getOptions().source === 'depth';
        for (let i = 0; i < CELLS; i++) {
            const o = i * 4;
            field[i] = depth ? data[o] / 255 : (data[o] * 0.2126 + data[o + 1] * 0.7152 + data[o + 2] * 0.0722) / 255;
        }
        consumeField();
    }

    // ── overlay ──
    let drawn = { version: -1, w: 0, h: 0, opacity: -1, density: -1 };
    let overlayHasContent = false;

    function drawOverlay(ctx, canvasW, canvasH, opts) {
        if (!ctx) return;
        const a = opts.opacity;
        const density = opts.gridDensity;
        if (drawn.version === version && drawn.w === canvasW && drawn.h === canvasH && drawn.opacity === a && drawn.density === density) return;
        drawn = { version, w: canvasW, h: canvasH, opacity: a, density };
        ctx.clearRect(0, 0, canvasW, canvasH);
        overlayHasContent = false;
        if (lastBlobs.length === 0) return;

        ctx.font = '10px "Segoe UI", system-ui, monospace';
        for (const blob of lastBlobs) {
            const ba = a * (blob.opacity != null ? blob.opacity : 1);
            if (ba < 0.01) continue;
            overlayHasContent = true;
            const bx = blob.x * canvasW, by = blob.y * canvasH;
            const bw = blob.w * canvasW, bh = blob.h * canvasH;
            const ccx = blob.cx * canvasW, ccy = blob.cy * canvasH;

            // subdivision grid inside the blob rect
            if (density >= 2) {
                ctx.strokeStyle = `rgba(255,255,255,${ba * 0.15})`;
                ctx.lineWidth = 1;
                ctx.beginPath();
                for (let i = 1; i < density; i++) {
                    const gx = bx + (bw * i / density);
                    ctx.moveTo(gx, by); ctx.lineTo(gx, by + bh);
                    const gy = by + (bh * i / density);
                    ctx.moveTo(bx, gy); ctx.lineTo(bx + bw, gy);
                }
                ctx.stroke();
            }

            // main bounding rectangle
            ctx.strokeStyle = `rgba(255,255,255,${ba})`;
            ctx.lineWidth = 2;
            ctx.strokeRect(bx, by, bw, bh);

            // corner brackets
            const bracketLen = Math.min(bw, bh, 14) * 0.35;
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.moveTo(bx, by + bracketLen); ctx.lineTo(bx, by); ctx.lineTo(bx + bracketLen, by);
            ctx.moveTo(bx + bw - bracketLen, by); ctx.lineTo(bx + bw, by); ctx.lineTo(bx + bw, by + bracketLen);
            ctx.moveTo(bx + bw, by + bh - bracketLen); ctx.lineTo(bx + bw, by + bh); ctx.lineTo(bx + bw - bracketLen, by + bh);
            ctx.moveTo(bx + bracketLen, by + bh); ctx.lineTo(bx, by + bh); ctx.lineTo(bx, by + bh - bracketLen);
            ctx.stroke();

            // centroid crosshair
            ctx.lineWidth = 1.5;
            const crossSize = 6;
            ctx.beginPath();
            ctx.moveTo(ccx - crossSize, ccy); ctx.lineTo(ccx + crossSize, ccy);
            ctx.moveTo(ccx, ccy - crossSize); ctx.lineTo(ccx, ccy + crossSize);
            ctx.stroke();

            // label
            ctx.fillStyle = `rgba(255,255,255,${ba * 0.9})`;
            ctx.fillText(`#${blob.id} ${(blob.area * 100).toFixed(1)}%`, bx + 3, by - 4);
        }
    }

    // clear once, not every frame: an untouched 2D canvas costs the compositor nothing
    function clearOverlay(ctx, canvasW, canvasH) {
        if (!ctx) return;
        if (overlayHasContent || drawn.w !== canvasW || drawn.h !== canvasH) ctx.clearRect(0, 0, canvasW, canvasH);
        overlayHasContent = false;
        drawn = { version: -1, w: canvasW, h: canvasH, opacity: -1, density: -1 };
    }

    return {
        // Call right after the frame reached the canvas, in the same task.
        analyze() {
            if (disposed) return;
            const env = webgpuContext();
            if (env && gpuState !== 'failed') {
                try {
                    if (analyzeGpu(env)) { stats.path = 'gpu'; return; }
                } catch (error) {
                    failGpu(error);
                }
            }
            stats.path = 'canvas';
            try { analyzeCanvas(); } catch { if (lastBlobs.length) { lastBlobs = []; version++; } }
        },
        reset() {
            if (stableBlobs.length === 0 && lastBlobs.length === 0) return;
            stableBlobs = [];
            lastBlobs = [];
            generation++;
            version++;
        },
        get blobs() { return lastBlobs; },
        get version() { return version; },
        stats,
        drawOverlay,
        clearOverlay,
        dispose() {
            disposed = true;
            generation++;
            releaseGpu();
        },
    };
}
