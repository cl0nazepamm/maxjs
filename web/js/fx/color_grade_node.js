// Brightness / Contrast grade as TSL nodes. The formula and its constants are in color_grade.js.
import { NoColorSpace, NoToneMapping } from 'three';
import {
    exp,
    premultiplyAlpha,
    renderOutput,
    unpremultiplyAlpha,
    vec4,
} from 'three/tsl';
import { GRADE_BRIGHTNESS_STOPS, GRADE_MIN_EXPONENT, GRADE_PIVOT } from './color_grade.js';

// linearRgb: a display-linear vec3 node. brightnessU / contrastU: float uniform nodes.
export function linearGradeNode(linearRgb, brightnessU, contrastU) {
    const gained = linearRgb.max(0.0).mul(exp(brightnessU.mul(GRADE_BRIGHTNESS_STOPS * Math.LN2)));
    const exponent = contrastU.add(1.0).max(GRADE_MIN_EXPONENT);
    return gained.div(GRADE_PIVOT).pow(exponent).mul(GRADE_PIVOT);
}

// The output transform of a RenderPipeline, with the grade between tone mapping and the output
// encode. The pipeline must have outputColorTransform = false: it then leaves the renderer's
// tone mapping and output color space in the node context, where RenderOutputNode reads them.
// The steps and their order are those of RenderOutputNode itself, on premultiplied input.
export function gradedRenderOutput(colorNode, brightnessU, contrastU) {
    const straight = unpremultiplyAlpha(vec4(colorNode.rgb, colorNode.a.clamp(0.0, 1.0)));
    const toneMapped = renderOutput(straight, null, NoColorSpace); // tone mapping only
    toneMapped.premultipliedAlpha = false;
    const graded = vec4(linearGradeNode(toneMapped.rgb, brightnessU, contrastU), toneMapped.a);
    const encoded = renderOutput(graded, NoToneMapping, null); // output color space only
    encoded.premultipliedAlpha = false;
    return premultiplyAlpha(encoded);
}
