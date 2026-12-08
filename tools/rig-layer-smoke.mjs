import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const THREE = require('../web/vendor/three-r187/build/three.cjs');
const { createLayerManager } = await import(new URL('../web/js/layer_manager.js', import.meta.url).href);

function authoredNode(handle, name, parentHandle = 0) {
    const node = new THREE.Group();
    node.name = name;
    node.matrixAutoUpdate = false;
    node.userData.maxjsHandle = handle;
    node.userData.maxjsParentHandle = parentHandle;
    return node;
}

function scopedBone(meshHandle, handle, x, y, z) {
    const bone = new THREE.Bone();
    bone.matrixAutoUpdate = false;
    bone.matrix.makeTranslation(x, y, z);
    bone.matrix.decompose(bone.position, bone.quaternion, bone.scale);
    bone.userData.maxjsHandle = `${meshHandle}:${handle}`;
    return bone;
}

function skinnedMesh(handle, name, bones) {
    const mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.name = name;
    mesh.matrixAutoUpdate = false;
    mesh.userData.maxjsHandle = handle;
    // Like the exporter: only bones whose parent is outside the skin hang on the mesh.
    for (const bone of bones) if (!bone.parent) mesh.add(bone);
    mesh.bind(new THREE.Skeleton(bones));
    return mesh;
}

const scene = new THREE.Scene();
const maxRoot = new THREE.Group();
scene.add(maxRoot);

const neck = authoredNode(481, 'CC_Base_NeckTwist02');
const head = authoredNode(482, 'CC_Base_Head', 481);
const facial = authoredNode(483, 'CC_Base_FacialBone', 482);
const rightEyeHelper = authoredNode(489, 'CC_Base_R_Eye', 483);
const leftEyeHelper = authoredNode(490, 'CC_Base_L_Eye', 483);
neck.add(head);
head.add(facial);
facial.add(rightEyeHelper, leftEyeHelper);
maxRoot.add(neck);

const bodyHead = scopedBone(546, 482, 0, 2, 0);
const bodyFacial = scopedBone(546, 483, 0, 0.2, 0);
bodyHead.add(bodyFacial);
const body = skinnedMesh(546, 'CC_Base_Body', [bodyHead, bodyFacial]);

const rightEye = scopedBone(552, 489, -0.4, 2.2, 0.5);
const leftEye = scopedBone(552, 490, 0.4, 2.2, 0.5);
const eyes = skinnedMesh(552, 'CC_Base_Eye', [rightEye, leftEye]);
maxRoot.add(body, eyes);

const nodeMap = new Map([
    [481, neck],
    [482, head],
    [483, facial],
    [489, rightEyeHelper],
    [490, leftEyeHelper],
    [546, body],
    ['546:482', bodyHead],
    ['546:483', bodyFacial],
    [552, eyes],
    ['552:489', rightEye],
    ['552:490', leftEye],
]);

const manager = createLayerManager({
    scene,
    camera: new THREE.PerspectiveCamera(50, 1, 0.1, 1000),
    renderer: { capabilities: {}, info: {}, domElement: { width: 800, height: 600 } },
    THREE,
    nodeMap,
    maxRoot,
});

await manager.mount('eye-gaze', (ctx) => {
    ctx.maxScene.getNode('552:489').transform.setRotationEuler(0, 0.2, 0, { mode: 'additive' });
    ctx.maxScene.getNode('552:490').transform.setRotationEuler(0, 0.2, 0, { mode: 'additive' });
    return {};
});

scene.updateMatrixWorld(true);
const rightEyeLocalWithGaze = rightEye.matrix.clone();
const rightEyeWorldBeforeHead = rightEye.matrixWorld.clone();
let headControl = null;

const headMount = await manager.mount('head-motion', (ctx) => {
    headControl = ctx.rig.bind('CC_Base_Head');
    return {
        onBeforeRender() {
            headControl.setRotationEuler(0.08, 0.12, -0.04, { order: 'YXZ' });
        },
    };
});

assert.equal(headMount.error, null, 'head rig layer mounts');
assert.equal(headControl.directCount, 1, 'rig binds the direct body head copy');
assert.equal(headControl.followerCount, 1, 'rig creates one follower for the isolated eye skin');
assert.equal(rightEye.parent?.userData?.maxjsRigFollower, true, 'eye roots receive a private hierarchy parent');

manager.update(1 / 60, 1 / 60);
manager.beforeRender(1 / 60);
scene.updateMatrixWorld(true);

assert.equal(rightEyeLocalWithGaze.equals(rightEye.matrix), true, 'eye-local gaze survives head motion untouched');
assert.equal(rightEyeWorldBeforeHead.equals(rightEye.matrixWorld), false, 'isolated eye roots follow the head in world space');
assert.equal(bodyHead.matrix.equals(new THREE.Matrix4().makeTranslation(0, 2, 0)), false, 'direct head bone receives the additive rotation');

assert.equal(manager.remove('head-motion'), true, 'head rig layer removes');
scene.updateMatrixWorld(true);
assert.equal(rightEye.parent, eyes, 'rig teardown restores the original eye hierarchy');
assert.equal(rightEyeLocalWithGaze.equals(rightEye.matrix), true, 'eye-local gaze remains after head rig teardown');
assert.equal(rightEyeWorldBeforeHead.equals(rightEye.matrixWorld), true, 'head follower teardown restores the eye world pose');

assert.equal(manager.remove('eye-gaze'), true, 'gaze layer removes');
assert.equal(rightEye.matrix.equals(new THREE.Matrix4().makeTranslation(-0.4, 2.2, 0.5)), true, 'gaze teardown restores the authored eye local');

// Partial skins under a driven chain: hair skinned only to the head, and a skin
// holding spine + head without the neck. Every control is bound and rotated;
// the partial skins must land exactly on the full body chain in either
// binding order, and teardown must restore their hierarchy and rest pose.
function boneAt(meshHandle, handle, position, euler = [0, 0, 0]) {
    const bone = new THREE.Bone();
    bone.matrixAutoUpdate = false;
    bone.matrix.compose(
        new THREE.Vector3(...position),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...euler)),
        new THREE.Vector3(1, 1, 1),
    );
    bone.matrix.decompose(bone.position, bone.quaternion, bone.scale);
    bone.userData.maxjsHandle = `${meshHandle}:${handle}`;
    return bone;
}

async function partialSkinScenario(bindOrder) {
    const chainScene = new THREE.Scene();
    const root = new THREE.Group();
    chainScene.add(root);
    const names = { 700: 'spine4', 701: 'neck1', 702: 'neck2', 703: 'head' };
    const rest = {
        700: [[0, 10, 0], [0.05, 0, 0]],
        701: [[0, 2, 0.3], [0.2, 0.1, 0]],
        702: [[0, 2, 0], [-0.1, 0, 0.05]],
        703: [[0, 3, 0.2], [0, 0.15, 0]],
    };
    const authored = {};
    for (const handle of [700, 701, 702, 703]) {
        authored[handle] = authoredNode(handle, names[handle], handle === 700 ? 0 : handle - 1);
    }
    authored[700].add(authored[701]);
    authored[701].add(authored[702]);
    authored[702].add(authored[703]);
    root.add(authored[700]);

    const bodyBones = [700, 701, 702, 703].map(h => boneAt(800, h, ...rest[h]));
    for (let i = 1; i < bodyBones.length; i++) bodyBones[i - 1].add(bodyBones[i]);
    const chainBody = skinnedMesh(800, 'body', bodyBones);
    chainBody.updateMatrixWorld(true);
    const headRestWorld = bodyBones[3].matrixWorld.clone();
    const spineRestWorld = bodyBones[0].matrixWorld.clone();

    const boneWithMatrix = (meshHandle, handle, matrix) => {
        const bone = boneAt(meshHandle, handle, [0, 0, 0]);
        bone.matrix.copy(matrix);
        bone.matrix.decompose(bone.position, bone.quaternion, bone.scale);
        return bone;
    };
    const hairHead = boneWithMatrix(801, 703, headRestWorld);
    const hair = skinnedMesh(801, 'hair', [hairHead]);
    const mixedSpine = boneWithMatrix(802, 700, spineRestWorld);
    const mixedHead = boneWithMatrix(802, 703, headRestWorld);
    const mixed = skinnedMesh(802, 'mixed', [mixedSpine, mixedHead]);
    root.add(chainBody, hair, mixed);

    const chainNodeMap = new Map();
    for (const handle of [700, 701, 702, 703]) chainNodeMap.set(handle, authored[handle]);
    for (const [handle, mesh] of [[800, chainBody], [801, hair], [802, mixed]]) {
        chainNodeMap.set(handle, mesh);
        for (const bone of mesh.skeleton.bones) chainNodeMap.set(bone.userData.maxjsHandle, bone);
    }

    const chainManager = createLayerManager({
        scene: chainScene,
        camera: new THREE.PerspectiveCamera(50, 1, 0.1, 1000),
        renderer: { capabilities: {}, info: {}, domElement: { width: 800, height: 600 } },
        THREE,
        nodeMap: chainNodeMap,
        maxRoot: root,
    });
    const rotations = {
        spine4: [0.05, 0.1, 0],
        neck1: [0.1, -0.2, 0.05],
        neck2: [-0.07, 0.15, 0.1],
        head: [0.12, 0.3, -0.08],
    };
    const controls = {};
    const mount = await chainManager.mount('idle', (ctx) => {
        for (const name of bindOrder) controls[name] = ctx.rig.bind(name);
        return {
            onBeforeRender() {
                for (const name of bindOrder) controls[name].setRotationEuler(...rotations[name], { order: 'XYZ' });
            },
        };
    });
    assert.equal(mount.error, null, `partial-skin layer mounts (${bindOrder.join(' > ')})`);

    const close = (a, b) => a.elements.every((v, i) => Math.abs(v - b.elements[i]) < 1e-9);
    for (let frame = 0; frame < 2; frame++) {
        chainManager.update(1 / 60, (frame + 1) / 60);
        chainManager.beforeRender(1 / 60);
        chainScene.updateMatrixWorld(true);
        const label = `${bindOrder.join(' > ')}, frame ${frame}`;
        assert.equal(close(hairHead.matrixWorld, bodyBones[3].matrixWorld), true, `head-only skin follows the whole chain (${label})`);
        assert.equal(close(mixedHead.matrixWorld, bodyBones[3].matrixWorld), true, `spine+head skin head matches the body (${label})`);
        assert.equal(close(mixedSpine.matrixWorld, bodyBones[0].matrixWorld), true, `spine+head skin spine matches the body (${label})`);
    }
    assert.equal(close(bodyBones[3].matrixWorld, headRestWorld), false, 'the driven chain actually moved the head');
    assert.equal(controls.neck1.followerCount, 2, 'neck1 follows both partial skins');
    assert.equal(controls.head.followerCount, 0, 'nothing below the head needs a head follower');

    assert.equal(chainManager.remove('idle'), true, 'partial-skin layer removes');
    chainScene.updateMatrixWorld(true);
    assert.equal(hairHead.parent, hair, 'teardown restores the hair root');
    assert.equal(mixedHead.parent, mixed, 'teardown restores the mixed head root');
    assert.equal(close(hairHead.matrixWorld, headRestWorld), true, 'teardown restores the hair rest pose');
    assert.equal(hair.children.some(child => child.userData?.maxjsRigFollower), false, 'no followers left on the hair');
}

await partialSkinScenario(['spine4', 'neck1', 'neck2', 'head']);
await partialSkinScenario(['head', 'neck2', 'neck1', 'spine4']);
await partialSkinScenario(['neck2', 'spine4', 'head', 'neck1']);

console.log('rig layer smoke ok');
