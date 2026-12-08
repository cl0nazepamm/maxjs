// Brightness / Contrast grade: the math, and the display filter for renderers without the node
// pipeline.
//
// There is one formula for every path. It is the grade PowerShot applies to its own output
// (powershotLinearGrade in vendor/powershot-threejs/pipeline.js), so the two sliders read the
// same with PowerShot on or off:
//
//   gained = max(c, 0) * 2^(2 * brightness)                    brightness +-1 is +-2 stops
//   out    = (gained / 0.18)^max(1 + contrast, 0.05) * 0.18    contrast pivots on 18% grey
//
// It runs on the tone-mapped, display-linear image, before the output encode.
//
// This file has no imports, so the classic WebGL snapshot can load it. The TSL node version is
// color_grade_node.js.

export const GRADE_PIVOT = 0.18;
export const GRADE_BRIGHTNESS_STOPS = 2.0;
export const GRADE_MIN_EXPONENT = 0.05;

const ACTIVE_EPSILON = 1.0e-6;
const DISPLAY_FILTER_ID = 'maxjs-color-grade';
const SVG_NS = 'http://www.w3.org/2000/svg';

function finiteOrZero(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
}

export function normalizeColorGrade(grading) {
    return {
        brightness: finiteOrZero(grading?.brightness),
        contrast: finiteOrZero(grading?.contrast),
    };
}

export function isColorGradeActive(grading) {
    const grade = normalizeColorGrade(grading);
    return Math.abs(grade.brightness) > ACTIVE_EPSILON || Math.abs(grade.contrast) > ACTIVE_EPSILON;
}

export function colorGradeGain(brightness) {
    return Math.exp(finiteOrZero(brightness) * GRADE_BRIGHTNESS_STOPS * Math.LN2);
}

export function colorGradeExponent(contrast) {
    return Math.max(1 + finiteOrZero(contrast), GRADE_MIN_EXPONENT);
}

// The grade of one display-linear channel value, on the CPU.
export function gradeLinearValue(value, grading) {
    const grade = normalizeColorGrade(grading);
    const gained = Math.max(finiteOrZero(value), 0) * colorGradeGain(grade.brightness);
    return Math.pow(gained / GRADE_PIVOT, colorGradeExponent(grade.contrast)) * GRADE_PIVOT;
}

function ensureDisplayFilter(doc) {
    const existing = doc.getElementById(DISPLAY_FILTER_ID);
    if (existing) return existing;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    const filter = doc.createElementNS(SVG_NS, 'filter');
    filter.setAttribute('id', DISPLAY_FILTER_ID);
    filter.setAttribute('x', '0');
    filter.setAttribute('y', '0');
    filter.setAttribute('width', '100%');
    filter.setAttribute('height', '100%');
    // The transfer below runs on linear values: the browser decodes and re-encodes sRGB.
    filter.setAttribute('color-interpolation-filters', 'linearRGB');
    const transfer = doc.createElementNS(SVG_NS, 'feComponentTransfer');
    for (const name of ['feFuncR', 'feFuncG', 'feFuncB']) {
        const channel = doc.createElementNS(SVG_NS, name);
        channel.setAttribute('type', 'gamma');
        channel.setAttribute('offset', '0');
        transfer.appendChild(channel);
    }
    filter.appendChild(transfer);
    svg.appendChild(filter);
    (doc.body || doc.documentElement).appendChild(svg);
    return filter;
}

// Renderers without the node pipeline (classic WebGLRenderer) cannot grade in their output
// stage. They get the same grade as a filter on the canvas element: an SVG gamma transfer
// (amplitude * c^exponent) in linear RGB is exactly the formula above. It is a display filter,
// so it is not in the drawing buffer: captures and the host viewport stream do not carry it.
// Pass an inactive grade to remove it. Returns whether a filter is applied.
export function syncDisplayColorGrade(canvas, grading) {
    if (!canvas?.style) return false;
    const doc = canvas.ownerDocument;
    if (!doc || !isColorGradeActive(grading)) {
        if (canvas.style.filter) canvas.style.filter = '';
        return false;
    }
    const grade = normalizeColorGrade(grading);
    const exponent = colorGradeExponent(grade.contrast);
    const amplitude = GRADE_PIVOT * Math.pow(colorGradeGain(grade.brightness) / GRADE_PIVOT, exponent);
    const filter = ensureDisplayFilter(doc);
    for (const channel of filter.querySelectorAll('feFuncR, feFuncG, feFuncB')) {
        channel.setAttribute('amplitude', String(amplitude));
        channel.setAttribute('exponent', String(exponent));
    }
    const reference = `url(#${DISPLAY_FILTER_ID})`;
    if (canvas.style.filter !== reference) canvas.style.filter = reference;
    return true;
}
