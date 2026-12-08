// node tools/split_smoke_server.mjs 8901
// playwright-cli open http://127.0.0.1:8901/ --browser=msedge
// playwright-cli run-code --filename=tools/viewport-camera-owner.playwright.js
//
// The booted editor, with the host turning its viewport stream (the max.js GPU Viewport) on and
// off. While the host shows the frame under its own gizmos, its viewport owns the camera: viewer
// navigation is off and host camera packets apply, whatever the saved camera lock says. The saved
// lock is untouched and applies again when the stream stops.
async page => {
    await page.waitForFunction(() => window.__SMOKE?.ready === true && !!window.__maxjs?.controls, null, { timeout: 60000 });
    const result = await page.evaluate(async () => {
        const { copyMaxArrayToWorld } = await import('./js/scene_space.js');
        const THREE = await import('three');
        const host = window.maxJS;
        const viewer = window.__maxjs;   // the viewer's inspection surface (debug_bridge.js)
        const button = document.getElementById('btnCamLock');
        if (!host?.dispatch || !button) throw Error('the editor did not boot');
        const hostCamera = (x) => ({ pos: [x, -300, 120], tgt: [0, 0, 40], up: [0, 0, 1], fov: 45, persp: true });
        const isAt = (x) => viewer.camera.position
            .distanceTo(copyMaxArrayToWorld(new THREE.Vector3(), [x, -300, 120])) < 1.0e-3;
        const steps = [];
        const record = (step) => {
            const state = {
                step,
                pressed: button.getAttribute('aria-pressed'),
                disabled: button.disabled,
                navigation: viewer.controls.enabled,
                title: button.title,
            };
            steps.push(state);
            return state;
        };
        const expect = (condition, message) => { if (!condition) throw Error(`${message}\n${JSON.stringify(steps, null, 2)}`); };

        // An unlocked viewer takes one host camera for its first pose and then navigates on its
        // own: the case that left a host viewport showing a frame of another camera.
        if (button.getAttribute('aria-pressed') === 'true') button.click();
        let state = record('unlocked');
        expect(state.pressed === 'false' && !state.disabled && state.navigation, 'could not unlock the viewer camera');
        host.dispatch({ type: 'cam', camera: hostCamera(100) });
        host.dispatch({ type: 'cam', camera: hostCamera(175) });
        expect(isAt(100), 'an unlocked viewer followed a second host camera packet');

        host.dispatch({ type: 'viewport_stream', enabled: true, width: 640, height: 360, maxFps: 0 });
        state = record('stream on');
        expect(state.pressed === 'true', 'the stream did not lock the camera');
        expect(state.disabled, 'the lock button can still be used while the host owns the camera');
        expect(!state.navigation, 'viewer navigation is still on while the host owns the camera');

        host.dispatch({ type: 'viewport_frame_request', seq: 1, camera: hostCamera(250) });
        expect(isAt(250), 'a requested frame was not drawn from the host camera');
        host.dispatch({ type: 'cam', camera: hostCamera(300) });
        expect(isAt(300), 'a host camera packet was ignored while the host owns the camera');

        button.click();     // disabled: must not reach the saved lock
        host.dispatch({ type: 'viewport_stream', enabled: false });
        state = record('stream off');
        expect(state.pressed === 'false' && !state.disabled && state.navigation,
            'the saved (unlocked) camera lock did not come back');
        host.dispatch({ type: 'cam', camera: hostCamera(400) });
        expect(isAt(300), 'the viewer followed the host camera after the stream stopped');

        // A locked viewer stays locked through a stream.
        button.click();
        host.dispatch({ type: 'viewport_stream', enabled: true, width: 640, height: 360, maxFps: 0 });
        state = record('locked, stream on');
        expect(state.pressed === 'true' && state.disabled && !state.navigation, 'a locked viewer changed under a stream');
        host.dispatch({ type: 'viewport_stream', enabled: false });
        state = record('locked, stream off');
        expect(state.pressed === 'true' && !state.disabled && !state.navigation, 'a locked camera did not stay locked');
        host.dispatch({ type: 'cam', camera: hostCamera(500) });
        expect(isAt(500), 'a locked viewer did not follow the host camera');

        return { steps, pageErrors: window.__SMOKE.pageErrors };
    });
    if (result.pageErrors.length) throw Error(JSON.stringify(result, null, 2));
    return result;
}
