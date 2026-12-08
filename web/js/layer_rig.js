// Hierarchy-aware skeletal controls exposed as ctx.rig.
//
// Max skin partitions own private Bone copies keyed as `${mesh}:${bone}`.
// A control can therefore appear directly in body/hair skeletons while a
// descendant-only island (eyes, teeth, accessories) contains only children of
// that control. A rig binding drives every direct copy and inserts an identity
// follower above descendant-only roots, preserving their own local animation.
//
// A skin root can sit below several driven controls it does not contain (hair
// skinned only to the head, under spine/neck controls). Each such control puts
// its own follower above that root; followers stack between the mesh and the
// root in authored order, ancestors outermost, and each one applies its
// control's delta measured at the control's rest pose. Stacked that way the
// deltas compose exactly like the authored chain, whatever order the controls
// update in.

import { freezePlainObject } from './layer_utils.js';

function createRigFacade({ THREE, nodeMap, maxScene, getAdapter, isActive = () => true }) {
    const bindings = new Map();

    const authoredHandleFromBone = (bone) => {
        const value = bone?.userData?.maxjsHandle;
        if (Number.isFinite(Number(value))) return Number(value);
        const text = String(value ?? '');
        const separator = text.lastIndexOf(':');
        if (separator < 0) return null;
        const handle = Number(text.slice(separator + 1));
        return Number.isFinite(handle) ? handle : null;
    };

    const parentHandleOf = (handle) => {
        const object = nodeMap.get(Number(handle));
        const parentHandle = Number(object?.userData?.maxjsParentHandle);
        return Number.isFinite(parentHandle) && parentHandle > 0 ? parentHandle : null;
    };

    const isFollowerProxy = (object) => object?.userData?.maxjsRigFollower === true;

    // A skin root: the mesh's own child, possibly under rig followers only.
    const isMeshLevelBone = (bone, mesh) => {
        let parent = bone?.parent;
        while (isFollowerProxy(parent)) parent = parent.parent;
        return parent === mesh;
    };

    const isFollowerAbove = (proxy, bone) => {
        for (let parent = bone?.parent; isFollowerProxy(parent); parent = parent.parent) {
            if (parent === proxy) return true;
        }
        return false;
    };

    const isAuthoredDescendant = (handle, ancestorHandle) => {
        const seen = new Set();
        let cursor = Number(handle);
        while (Number.isFinite(cursor) && cursor > 0 && !seen.has(cursor)) {
            if (cursor === ancestorHandle) return handle !== ancestorHandle;
            seen.add(cursor);
            cursor = parentHandleOf(cursor);
        }
        return false;
    };

    function createBinding(target, options = {}) {
        const targetAdapter = maxScene.resolve(target, { exact: options.exact !== false });
        if (!targetAdapter) return null;

        const targetHandle = Number(targetAdapter.handle);
        if (!Number.isFinite(targetHandle)) return null;
        const directBones = new Map();
        // root bone -> { mesh, root, proxy }
        const followers = new Map();
        const deltaMatrix = new THREE.Matrix4();
        const deltaQuaternion = new THREE.Quaternion();
        const deltaEuler = new THREE.Euler();
        const targetWorld = new THREE.Matrix4();
        const targetWorldInverse = new THREE.Matrix4();
        const worldDelta = new THREE.Matrix4();
        const meshWorldInverse = new THREE.Matrix4();
        const proxyLocal = new THREE.Matrix4();
        const restLocal = new THREE.Matrix4();
        let disposed = false;

        function resetFollower(entry) {
            entry.proxy.matrix.identity();
            entry.proxy.matrixWorldNeedsUpdate = true;
            entry.proxy.updateWorldMatrix(false, true);
        }

        // Splice the follower out: whatever it held (the root or an inner
        // follower) moves up to its parent.
        function disposeFollower(entry) {
            resetFollower(entry);
            const parent = entry.proxy.parent;
            if (!parent?.isObject3D) return;
            for (const child of [...entry.proxy.children]) parent.add(child);
            parent.remove(entry.proxy);
        }

        // One follower per descendant-only root, placed below the followers of
        // this control's authored ancestors and above those of its descendants.
        function ensureFollower(mesh, root) {
            const existing = followers.get(root);
            if (existing) {
                if (existing.mesh === mesh && isFollowerAbove(existing.proxy, root)) return existing;
                disposeFollower(existing);
                followers.delete(root);
            }
            const chain = [];
            for (let parent = root.parent; isFollowerProxy(parent); parent = parent.parent) chain.unshift(parent);
            let outer = mesh;
            let inner = root;
            for (const follower of chain) {
                const followerTarget = Number(follower.userData.maxjsRigTargetHandle);
                if (!isAuthoredDescendant(targetHandle, followerTarget)) {
                    inner = follower;
                    break;
                }
                outer = follower;
            }
            const proxy = new THREE.Object3D();
            proxy.name = `__maxjs_rig_${targetHandle}_${mesh.userData?.maxjsHandle ?? mesh.id}__`;
            proxy.matrixAutoUpdate = false;
            proxy.matrix.identity();
            proxy.userData.maxjsRigFollower = true;
            proxy.userData.maxjsRigTargetHandle = targetHandle;
            outer.add(proxy);
            proxy.add(inner);
            proxy.updateWorldMatrix(false, true);
            const entry = { mesh, root, proxy };
            followers.set(root, entry);
            return entry;
        }

        function refresh() {
            if (disposed || !isActive()) return false;
            const nextDirect = new Map();
            const nextRoots = new Set();
            const seenMeshes = new Set();

            for (const object of nodeMap.values()) {
                if (!object?.isSkinnedMesh || !object.skeleton || seenMeshes.has(object)) continue;
                seenMeshes.add(object);
                const bones = object.skeleton.bones ?? [];
                for (const bone of bones) {
                    if (authoredHandleFromBone(bone) !== targetHandle) continue;
                    const scopedHandle = bone.userData?.maxjsHandle;
                    const adapter = getAdapter(scopedHandle, bone);
                    if (adapter) nextDirect.set(scopedHandle, adapter);
                }
                if (options.followDescendants === false) continue;

                // Roots below this control whose skin lacks the bones in
                // between, including skins that also hold a direct copy.
                for (const bone of bones) {
                    if (!isMeshLevelBone(bone, object)) continue;
                    if (!isAuthoredDescendant(authoredHandleFromBone(bone), targetHandle)) continue;
                    ensureFollower(object, bone);
                    nextRoots.add(bone);
                }
            }

            if (nextDirect.size === 0 && targetAdapter.raw?.isBone) {
                nextDirect.set(targetAdapter.handle, targetAdapter);
            }

            for (const [handle, adapter] of directBones) {
                if (!nextDirect.has(handle) && adapter?.transform?.hasOverride) adapter.transform.clear();
            }
            directBones.clear();
            for (const [handle, adapter] of nextDirect) directBones.set(handle, adapter);

            for (const [root, entry] of [...followers]) {
                if (nextRoots.has(root)) continue;
                disposeFollower(entry);
                followers.delete(root);
            }
            return directBones.size > 0 || followers.size > 0;
        }

        // Local matrix without runtime overrides (an overridden bone keeps its
        // pre-override base in the transform state).
        function restLocalOf(bone) {
            const handle = bone.userData?.maxjsHandle;
            const transform = handle != null ? getAdapter(handle, bone)?.transform : null;
            if (transform?.hasOverride) {
                const base = transform.baseSnapshot();
                if (Array.isArray(base?.matrix)) return restLocal.fromArray(base.matrix);
            }
            return restLocal.copy(bone.matrix);
        }

        // Rest world of the target: a direct copy's chain of pre-override
        // locals up to its mesh, followers skipped (they are identity at rest).
        function getRestTargetWorld() {
            const representative = directBones.values().next().value;
            const raw = representative?.raw;
            if (raw?.isObject3D) {
                targetWorld.identity();
                let node = raw;
                while (node?.isBone || isFollowerProxy(node)) {
                    if (node.isBone) targetWorld.premultiply(restLocalOf(node));
                    node = node.parent;
                }
                if (node?.isObject3D) {
                    node.updateWorldMatrix(true, false);
                    targetWorld.premultiply(node.matrixWorld);
                }
                return targetWorld;
            }

            const authored = targetAdapter.raw;
            if (!authored?.isObject3D) return null;
            authored.updateWorldMatrix(true, false);
            return targetWorld.copy(authored.matrixWorld);
        }

        function applyFollowers() {
            if (followers.size === 0) return;
            const baseWorld = getRestTargetWorld();
            if (!baseWorld) return;
            targetWorldInverse.copy(baseWorld).invert();
            worldDelta.copy(baseWorld).multiply(deltaMatrix).multiply(targetWorldInverse);

            for (const entry of followers.values()) {
                entry.mesh.updateWorldMatrix(true, false);
                meshWorldInverse.copy(entry.mesh.matrixWorld).invert();
                proxyLocal.copy(meshWorldInverse).multiply(worldDelta).multiply(entry.mesh.matrixWorld);
                entry.proxy.matrix.copy(proxyLocal);
                entry.proxy.matrixWorldNeedsUpdate = true;
                entry.proxy.updateWorldMatrix(false, true);
            }
        }

        function applyDirect(method, args, order) {
            for (const adapter of directBones.values()) {
                if (!adapter?.exists) continue;
                adapter.transform[method](...args, { mode: 'additive', order });
            }
        }

        function setRotationEuler(x = 0, y = 0, z = 0, setOptions = {}) {
            if (disposed || !isActive()) return false;
            refresh();
            const order = setOptions.order || 'XYZ';
            deltaQuaternion.setFromEuler(deltaEuler.set(x, y, z, order));
            deltaMatrix.makeRotationFromQuaternion(deltaQuaternion);
            applyDirect('setRotationEuler', [x, y, z], order);
            applyFollowers();
            return directBones.size > 0 || followers.size > 0;
        }

        function setQuaternion(x = 0, y = 0, z = 0, w = 1) {
            if (disposed || !isActive()) return false;
            refresh();
            deltaQuaternion.set(x, y, z, w).normalize();
            deltaMatrix.makeRotationFromQuaternion(deltaQuaternion);
            applyDirect('setQuaternion', [
                deltaQuaternion.x,
                deltaQuaternion.y,
                deltaQuaternion.z,
                deltaQuaternion.w,
            ]);
            applyFollowers();
            return directBones.size > 0 || followers.size > 0;
        }

        function clear() {
            if (disposed) return false;
            let changed = false;
            for (const adapter of directBones.values()) {
                if (adapter?.transform?.hasOverride) changed = adapter.transform.clear() || changed;
            }
            for (const entry of followers.values()) {
                resetFollower(entry);
                changed = true;
            }
            deltaQuaternion.identity();
            deltaMatrix.identity();
            return changed;
        }

        function dispose() {
            if (disposed) return;
            if (isActive()) clear();
            for (const entry of followers.values()) disposeFollower(entry);
            followers.clear();
            directBones.clear();
            disposed = true;
            bindings.delete(targetHandle);
        }

        refresh();
        return freezePlainObject({
            get target() { return targetAdapter; },
            get exists() { return !disposed && targetAdapter.exists; },
            get directCount() { return directBones.size; },
            get followerCount() { return new Set([...followers.values()].map(entry => entry.mesh)).size; },
            refresh,
            setRotationEuler,
            setQuaternion,
            clear,
            dispose,
        });
    }

    const facade = freezePlainObject({
        bind(target, options = {}) {
            if (!isActive()) return null;
            const resolved = maxScene.resolve(target, { exact: options.exact !== false });
            const handle = Number(resolved?.handle);
            if (!Number.isFinite(handle)) return null;
            const existing = bindings.get(handle);
            if (existing) return existing;
            const binding = createBinding(resolved, options);
            if (binding) bindings.set(handle, binding);
            return binding;
        },
        disposeAll() {
            for (const binding of [...bindings.values()]) binding.dispose();
            bindings.clear();
        },
    });
    return facade;
}

export { createRigFacade };
