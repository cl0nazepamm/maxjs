// node tools/split_smoke_server.mjs 8901
// playwright-cli open http://127.0.0.1:8901/ --browser=msedge
// playwright-cli run-code --filename=tools/color-grade.playwright.js
//
// Brightness / Contrast against real renderers. A flat plate of a known colour goes through the
// editor facade and through the snapshot runtime. The pixel on the canvas must be the grade of
// web/js/fx/color_grade.js applied to the tone-mapped picture, in the drawing buffer and not as a
// canvas filter, and the two runtimes must agree. PowerShot grades its own output, so the pipeline
// grade must stay out of its way; Shader Lab takes the grade on its input (its library loads from
// esm.sh: without it that part reports itself skipped). Then the booted editor: the panel slider
// must reach the frame a host viewport asks for. Last, the display filter that a renderer without
// the node pipeline gets is checked against the same formula.
async page => {
    await page.waitForFunction(() => window.__SMOKE?.ready === true && !!window.__maxjs?.fx, null, { timeout: 60000 });
    const errors = [];
    const onConsole = msg => { if (msg.type() === 'error') errors.push(msg.text()); };
    const onError = error => errors.push(error.message);
    page.on('console', onConsole);
    page.on('pageerror', onError);
    try {
        const result = await page.evaluate(async () => {
            const THREE = await import('three');
            const { createMaxJSFxController } = await import('./js/maxjs_fx.js');
            const { createSnapshotFx } = await import('./js/snapshot_fx.js');
            const { createShaderLabFx } = await import('./js/shader_lab_fx.js');
            const { defaultParamsFor } = await import('./js/shader_lab_schema.js');
            const { gradeLinearValue, syncDisplayColorGrade } = await import('./js/fx/color_grade.js');

            const SIZE = 64;
            const encode = (value) => {
                const v = Math.min(1, Math.max(0, value));
                return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
            };
            const decode = (byte) => {
                const v = byte / 255;
                return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
            };
            const graded = (linear, grade) => linear.map((v) => encode(gradeLinearValue(v, grade)));

            const probe = document.createElement('canvas');
            probe.width = probe.height = SIZE;
            probe.style.display = 'none';
            document.body.appendChild(probe);
            const probeCtx = probe.getContext('2d', { willReadFrequently: true });
            // The mean of the middle of a canvas as it is presented. Call it in the same task as
            // the render. `filter` draws through a CSS filter, as the page would show the canvas.
            const readCanvas = (canvas, filter = 'none') => {
                probeCtx.filter = filter;
                probeCtx.clearRect(0, 0, SIZE, SIZE);
                probeCtx.drawImage(canvas, 0, 0, SIZE, SIZE);
                const data = probeCtx.getImageData(SIZE / 2 - 4, SIZE / 2 - 4, 8, 8).data;
                const sum = [0, 0, 0];
                for (let i = 0; i < data.length; i += 4) {
                    sum[0] += data[i];
                    sum[1] += data[i + 1];
                    sum[2] += data[i + 2];
                }
                return sum.map((v) => Math.round((v / (data.length / 4)) * 100) / 100);
            };
            const expectNear = (label, got, want, tolerance) => {
                if (got.some((value, i) => Math.abs(value - want[i]) > tolerance)) {
                    throw Error(`${label}: got ${got.join(', ')}, expected ${want.join(', ')} (+-${tolerance})`);
                }
            };

            const PLATE = [0.18, 0.05, 0.6];
            const HDR_PLATE = [0.18, 0.6, 2.5];
            const GRADES = [
                { brightness: 0.25, contrast: 0.2 },
                { brightness: -0.3, contrast: -0.25 },
                { brightness: 0.5, contrast: 0 },
            ];
            const out = [];

            for (const backend of ['WebGPU', 'TSL_GL']) {
                const renderer = new THREE.WebGPURenderer({ antialias: false, forceWebGL: backend === 'TSL_GL' });
                renderer.setPixelRatio(1);
                renderer.setSize(SIZE, SIZE, false);
                await renderer.init();
                if (backend === 'WebGPU' && !renderer.backend.isWebGPUBackend) throw Error('WebGPU unavailable');
                renderer.toneMapping = THREE.NoToneMapping;
                const canvas = renderer.domElement;

                const scene = new THREE.Scene();
                const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
                camera.position.z = 5;
                const material = new THREE.MeshBasicMaterial();
                scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
                const setPlate = (linear) => material.color.setRGB(linear[0], linear[1], linear[2], THREE.LinearSRGBColorSpace);

                const fxErrors = [];
                const fx = createMaxJSFxController({
                    renderer, scene, camera, backendLabel: backend,
                    onError: (...args) => fxErrors.push(args.map(String).join(' ')),
                });
                const shoot = (frames = 2) => {
                    for (let i = 0; i < frames; i += 1) fx.render();
                    return readCanvas(canvas);
                };
                const report = { backend };

                // No tone mapping: the pixel is the formula on the plate colour itself.
                setPlate(PLATE);
                const plain = shoot();
                expectNear(`${backend} ungraded plate`, plain, PLATE.map(encode), 2);
                if (fx.isPipelineRenderActive()) throw Error(`${backend}: a pipeline is built with nothing on`);
                report.linear = [];
                for (const grade of GRADES) {
                    fx.setColorGrading(grade);
                    const pixel = shoot();
                    expectNear(`${backend} grade ${JSON.stringify(grade)}`, pixel, graded(PLATE, grade), 2);
                    if (!fx.isPipelineRenderActive() || !fx.isColorGradingActive()) {
                        throw Error(`${backend}: the grade did not build the pipeline`);
                    }
                    if (canvas.style.filter) throw Error(`${backend}: the canvas has a filter: ${canvas.style.filter}`);
                    report.linear.push({ grade, pixel });
                }
                fx.setColorGrading({ brightness: 0, contrast: 0 });
                expectNear(`${backend} grade off again`, shoot(), plain, 1);
                if (fx.isPipelineRenderActive()) throw Error(`${backend}: the pipeline outlived the grade`);

                // Tone mapped: the grade applies to the tone-mapped picture, whatever the curve.
                // The ungraded frame is that picture, so grading it on the CPU gives the answer.
                report.toneMapped = [];
                let editorToneMapped = null;
                for (const [name, mode] of [['ACES', THREE.ACESFilmicToneMapping], ['AgX', THREE.AgXToneMapping]]) {
                    renderer.toneMapping = mode;
                    setPlate(HDR_PLATE);
                    const base = shoot();
                    const grade = GRADES[0];
                    fx.setColorGrading(grade);
                    const pixel = shoot();
                    expectNear(`${backend} ${name} graded after the curve`, pixel, graded(base.map(decode), grade), 4);
                    if (pixel.every((value, i) => Math.abs(value - base[i]) < 3)) {
                        throw Error(`${backend} ${name}: the grade changed nothing`);
                    }
                    report.toneMapped.push({ name, base, pixel });
                    if (name === 'ACES') editorToneMapped = pixel;
                    fx.setColorGrading({ brightness: 0, contrast: 0 });
                }

                // PowerShot grades its own output. A pipeline grade left in the state must not
                // grade a second time; PowerShot's own brightness is what moves the picture.
                renderer.toneMapping = THREE.NoToneMapping;
                setPlate(PLATE);
                fx.setColorGrading({ brightness: 0.5, contrast: 0.3 });
                fx.setPowerShotOptions({ freezeNoise: true });
                fx.setPowerShotEnabled(true);
                const powerShotWithGradeState = shoot(4);
                fx.setPowerShotEnabled(false);
                fx.setColorGrading({ brightness: 0, contrast: 0 });
                fx.setPowerShotEnabled(true);
                const powerShotAlone = shoot(4);
                expectNear(`${backend} PowerShot with a pipeline grade in the state`,
                    powerShotWithGradeState, powerShotAlone, 3);
                fx.setPowerShotOptions({ brightness: 0.5 });
                const powerShotBrighter = shoot(4);
                if (!(powerShotBrighter[0] + powerShotBrighter[1] + powerShotBrighter[2]
                    > powerShotAlone[0] + powerShotAlone[1] + powerShotAlone[2] + 20)) {
                    throw Error(`${backend}: PowerShot brightness did not brighten `
                        + `(${powerShotAlone.join(', ')} -> ${powerShotBrighter.join(', ')})`);
                }
                fx.setPowerShotOptions({ brightness: 0 });
                fx.setPowerShotEnabled(false);
                report.powerShot = { powerShotAlone, powerShotWithGradeState, powerShotBrighter };

                // Shader Lab stylizes a display picture, so it is given the graded, tone-mapped
                // one. Pixelation leaves a flat plate as it is: the pixel is the formula again.
                {
                    const lab = createShaderLabFx({ THREE, renderer, scene, camera });
                    let labFrames = 0;
                    const renderTexture = lab.renderTexture;
                    lab.renderTexture = (...args) => { labFrames += 1; return renderTexture(...args); };
                    fx.setShaderLabFx(lab);
                    const config = {
                        composition: { width: SIZE, height: SIZE },
                        layers: [{
                            id: 'grade-test', kind: 'effect', type: 'pixelation', name: 'Pixelation', visible: true,
                            opacity: 1, hue: 0, saturation: 1, blendMode: 'normal', compositeMode: 'filter',
                            params: defaultParamsFor('pixelation'),
                        }],
                        timeline: { duration: 6, loop: true, tracks: [] },
                    };
                    await lab.enable({
                        config,
                        enabled: true,
                        passes: [{ id: 'legacy-main', enabled: true, slot: 'finalStylize', requires: ['color'], config }],
                    });
                    const deadline = performance.now() + 20000;
                    while (!lab.isReady() && !lab.getError() && performance.now() < deadline) {
                        await new Promise((resolve) => setTimeout(resolve, 50));
                    }
                    if (!lab.isReady()) {
                        report.shaderLab = `skipped: ${lab.getError() || 'the library did not load'}`;
                    } else {
                        // The library settles over a few frames; the last one is read in its task.
                        const shootLab = async () => {
                            for (let i = 0; i < 3; i += 1) {
                                fx.render();
                                await new Promise((resolve) => setTimeout(resolve, 30));
                            }
                            fx.render();
                            return readCanvas(canvas);
                        };
                        renderer.toneMapping = THREE.ACESFilmicToneMapping;
                        const base = await shootLab();
                        if (labFrames === 0) throw Error(`${backend}: Shader Lab did not draw the frame`);
                        const pixels = [];
                        for (const grade of GRADES.slice(0, 2)) {
                            fx.setColorGrading(grade);
                            const pixel = await shootLab();
                            expectNear(`${backend} Shader Lab grade ${JSON.stringify(grade)}`,
                                pixel, graded(base.map(decode), grade), 3);
                            if (canvas.style.filter) throw Error(`${backend}: Shader Lab left a canvas filter`);
                            pixels.push(pixel);
                        }
                        fx.setColorGrading({ brightness: 0, contrast: 0 });
                        expectNear(`${backend} Shader Lab grade off again`, await shootLab(), base, 1);
                        report.shaderLab = { base, pixels, labFrames };
                    }
                    lab.disable();
                    fx.setShaderLabFx(null);
                }

                // The snapshot runtime replays the same state through the same core.
                renderer.toneMapping = THREE.ACESFilmicToneMapping;
                setPlate(HDR_PLATE);
                const snapshotFx = await createSnapshotFx({ renderer, scene, camera, postFx: [], backendLabel: backend });
                if (snapshotFx.ownsColorGrade() !== true) throw Error(`${backend}: the snapshot does not own the grade`);
                snapshotFx.restoreState({ colorGrading: GRADES[0] }, {});
                if (!snapshotFx.isEnabled()) throw Error(`${backend}: a graded snapshot has no pipeline`);
                snapshotFx.render();
                snapshotFx.render();
                const snapshotPixel = readCanvas(canvas);
                expectNear(`${backend} snapshot matches the editor`, snapshotPixel, editorToneMapped, 1);
                snapshotFx.restoreState({}, {});
                if (snapshotFx.isEnabled()) throw Error(`${backend}: the snapshot pipeline outlived the grade`);
                snapshotFx.dispose();
                report.snapshot = snapshotPixel;

                if (fxErrors.length) throw Error(`${backend}: ${fxErrors.join(' | ')}`);
                out.push(report);
                renderer.dispose();
            }

            // The display filter (classic WebGLRenderer: no node pipeline) is the same formula.
            {
                const flat = document.createElement('canvas');
                flat.width = flat.height = SIZE;
                document.body.appendChild(flat);
                const flatCtx = flat.getContext('2d');
                const bytes = PLATE.map(encode);
                flatCtx.fillStyle = `rgb(${bytes.join(',')})`;
                flatCtx.fillRect(0, 0, SIZE, SIZE);
                const filters = [];
                for (const grade of GRADES) {
                    if (syncDisplayColorGrade(flat, grade) !== true) throw Error('the display filter was not applied');
                    const pixel = readCanvas(flat, flat.style.filter);
                    expectNear(`display filter ${JSON.stringify(grade)}`, pixel, graded(bytes.map(decode), grade), 3);
                    filters.push({ grade, pixel });
                }
                syncDisplayColorGrade(flat, null);
                if (flat.style.filter) throw Error('the display filter was not removed');
                flat.remove();
                out.push({ displayFilter: filters });
            }

            // The booted editor: the Brightness slider of the panel, in the frame a host viewport
            // asks for. This is the frame the max.js GPU Viewport shows.
            {
                const host = window.maxJS;
                const viewer = window.__maxjs;      // the viewer's inspection surface (debug_bridge.js)
                const T = viewer.THREE;
                const editorCanvas = viewer.renderer.domElement;
                const plate = new T.Mesh(new T.PlaneGeometry(1000, 1000),
                    new T.MeshBasicMaterial({ depthTest: false, side: T.DoubleSide }));
                plate.material.color.setRGB(PLATE[0], PLATE[1], PLATE[2], T.LinearSRGBColorSpace);
                plate.frustumCulled = false;
                plate.quaternion.copy(viewer.camera.quaternion);
                plate.position.copy(viewer.camera.position)
                    .add(new T.Vector3(0, 0, -50).applyQuaternion(viewer.camera.quaternion));
                viewer.scene.add(plate);
                const slider = document.getElementById('fx-tonemapping-brightness');
                const setSlider = (value) => {
                    slider.value = String(value);
                    slider.dispatchEvent(new Event('input', { bubbles: true }));
                };
                let request = 0;
                const shootEditor = () => {
                    host.dispatch({ type: 'viewport_frame_request', seq: request += 1 });
                    return readCanvas(editorCanvas);
                };
                host.dispatch({ type: 'viewport_stream', enabled: true, width: 640, height: 360, maxFps: 0 });
                try {
                    const base = shootEditor();
                    if (base[0] + base[1] + base[2] < 30) throw Error(`editor: the plate is not in the frame (${base.join(', ')})`);
                    setSlider(0.25);
                    const pixel = shootEditor();
                    expectNear('editor: the slider in the requested frame',
                        pixel, graded(base.map(decode), { brightness: 0.25, contrast: 0 }), 3);
                    if (!viewer.fx.isColorGradingActive()) throw Error('editor: the slider did not reach the pipeline');
                    if (editorCanvas.style.filter) throw Error(`editor: the canvas has a filter: ${editorCanvas.style.filter}`);
                    setSlider(0);
                    expectNear('editor: the slider back at zero', shootEditor(), base, 1);
                    out.push({ editor: { base, pixel } });
                } finally {
                    setSlider(0);
                    host.dispatch({ type: 'viewport_stream', enabled: false });
                    viewer.scene.remove(plate);
                    plate.geometry.dispose();
                    plate.material.dispose();
                }
            }

            probe.remove();
            return out;
        });
        if (errors.length) throw Error(JSON.stringify({ result, errors }, null, 2));
        return result;
    } finally {
        page.off('console', onConsole);
        page.off('pageerror', onError);
    }
}
