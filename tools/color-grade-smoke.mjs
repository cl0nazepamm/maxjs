// color-grade-smoke.mjs - Brightness / Contrast: the formula, and where it is wired.
//
// The grade is one formula (web/js/fx/color_grade.js) applied in the post pipeline's output, after
// tone mapping. PowerShot keeps its own copy of the formula in its vendored pipeline; the two must
// stay the same, or the sliders would read differently with PowerShot on and off. The render check
// against real renderers is tools/color-grade.playwright.js.
//
// Usage: node tools/color-grade-smoke.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
    GRADE_BRIGHTNESS_STOPS,
    GRADE_MIN_EXPONENT,
    GRADE_PIVOT,
    colorGradeExponent,
    colorGradeGain,
    gradeLinearValue,
    isColorGradeActive,
    normalizeColorGrade,
} from '../web/js/fx/color_grade.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const near = (actual, expected, message) =>
    assert.ok(Math.abs(actual - expected) <= 1.0e-9 * Math.max(1, Math.abs(expected)),
        `${message}: ${actual} is not ${expected}`);

// ── The formula ─────────────────────────────────────────────────────────────
{
    for (const value of [0, 0.01, 0.18, 0.5, 1, 4]) {
        near(gradeLinearValue(value, { brightness: 0, contrast: 0 }), value, 'a zero grade changes nothing');
    }
    near(gradeLinearValue(0.1, { brightness: 1 }), 0.4, 'brightness +1 is two stops up');
    near(gradeLinearValue(0.4, { brightness: -1 }), 0.1, 'brightness -1 is two stops down');
    for (const contrast of [-1, -0.5, 0.5, 1]) {
        near(gradeLinearValue(GRADE_PIVOT, { contrast }), GRADE_PIVOT, '18% grey is the contrast pivot');
    }
    assert.ok(gradeLinearValue(0.5, { contrast: 0.5 }) > 0.5, 'contrast pushes values above the pivot up');
    assert.ok(gradeLinearValue(0.05, { contrast: 0.5 }) < 0.05, 'contrast pushes values below the pivot down');
    near(colorGradeExponent(-5), GRADE_MIN_EXPONENT, 'the contrast exponent has a floor');
    near(gradeLinearValue(-1, { brightness: 1 }), 0, 'negative input is black');

    assert.equal(isColorGradeActive({ brightness: 0, contrast: 0 }), false);
    assert.equal(isColorGradeActive(null), false);
    assert.equal(isColorGradeActive({ brightness: NaN, contrast: 'x' }), false);
    assert.equal(isColorGradeActive({ brightness: 0.01 }), true);
    assert.equal(isColorGradeActive({ contrast: -0.01 }), true);
    assert.deepEqual(normalizeColorGrade({ brightness: '0.25' }), { brightness: 0.25, contrast: 0 });
}

// ── PowerShot's copy of the formula is the same ─────────────────────────────
{
    const vendor = read('web/vendor/powershot-threejs/pipeline.js');
    const pivot = vendor.match(/const GRADE_PIVOT = ([0-9.]+);/);
    assert.ok(pivot, 'powershotLinearGrade has a pivot constant');
    assert.equal(Number(pivot[1]), GRADE_PIVOT, 'same contrast pivot');
    const gain = vendor.match(/ctx\.outputBrightness\.mul\(([0-9.]+) \* Math\.LN2\)/);
    assert.ok(gain, 'powershotLinearGrade gains by stops');
    assert.equal(Number(gain[1]), GRADE_BRIGHTNESS_STOPS, 'same stops per brightness unit');
    near(colorGradeGain(1), Math.exp(Number(gain[1]) * Math.LN2), 'same gain');
    const floor = vendor.match(/ctx\.outputContrast\.add\(1\.0\)\.max\(([0-9.]+)\)/);
    assert.ok(floor, 'powershotLinearGrade floors its exponent');
    assert.equal(Number(floor[1]), GRADE_MIN_EXPONENT, 'same exponent floor');
    assert.match(vendor, /gained\.div\(GRADE_PIVOT\)\.pow\(exponent\)\.mul\(GRADE_PIVOT\)/);

    const node = read('web/js/fx/color_grade_node.js');
    assert.match(node, /linearRgb\.max\(0\.0\)\.mul\(exp\(brightnessU\.mul\(GRADE_BRIGHTNESS_STOPS \* Math\.LN2\)\)\)/);
    assert.match(node, /contrastU\.add\(1\.0\)\.max\(GRADE_MIN_EXPONENT\)/);
    assert.match(node, /gained\.div\(GRADE_PIVOT\)\.pow\(exponent\)\.mul\(GRADE_PIVOT\)/);
}

// ── Wiring: graded in the pipeline output, in the editor and in snapshots ───
{
    const core = read('web/js/fx/core.js');
    assert.match(core, /postProcessing\.outputColorTransform = false;/,
        'the core takes over the output transform to grade after tone mapping');
    assert.match(core, /gradedRenderOutput\(\s*node, uniforms\.outputBrightnessU, uniforms\.outputContrastU\)/);
    assert.doesNotMatch(core, /postProcessing\.outputNode = ctx\.withBeautyAlpha/,
        'every pipeline output goes through setPipelineOutput');

    for (const path of ['web/js/maxjs_fx.js', 'web/js/snapshot_fx.js']) {
        const facade = read(path);
        assert.match(facade, /core\.isOutputGradeActive\(\)/, `${path} builds the pipeline for a grade`);
        assert.match(facade, /isOutputGradeSuppressed:/, `${path} tells the core when a final stage grades`);
        assert.match(facade, /getOutputGrade: \(\) => state\.colorGrading/, `${path} gives Shader Lab the grade`);
        assert.doesNotMatch(facade, /style\.filter/, `${path} does not grade with a canvas filter`);
    }
    assert.doesNotMatch(read('web/js/snapshot_boot.js'), /style\.filter|brightness\(\$\{/,
        'the snapshot boot does not build CSS brightness / contrast filters');
    assert.match(read('web/js/editor/pathtracing_glue.js'), /isColorGradingActive/,
        'a path-traced frame goes through the post stack when it is graded');
}

console.log('color-grade-smoke: OK');
