#!/usr/bin/env node
//
// deploy-web.mjs — mirror this repo's `web/` runtime into an explicit target.
//
// Development normally points MAXJS_WEB_DIR directly at this repo's `web/`
// folder and needs no deploy step. Use this script only when intentionally
// refreshing a separate packaged or project-local runtime.
//
// Usage:
//   node scripts/deploy-web.mjs --target=PATH
//   node scripts/deploy-web.mjs --target=PATH --watch
//   node scripts/deploy-web.mjs --target=PATH --paths=js,snapshot.html
//   node scripts/deploy-web.mjs --target=PATH --include-vendor --prune
//
// Behavior:
//   - Files in web/* that are newer (or missing in dst) are copied.
//   - Files only in the target are left alone unless --prune is passed,
//     which deletes them from the subtrees this run mirrors (removed
//     modules, old vendor trees). Other top-level target entries are
//     never touched.
//   - vendor/ is huge but rarely changes, so it is skipped unless
//     --include-vendor is passed. Pass it after a vendor bump; the first
//     sync of it is the slow one.
//   - node_modules/ and the npm manifests are never mirrored: the runtime
//     loads nothing from them.

import { stat, mkdir, readdir, copyFile, rm } from 'node:fs/promises';
import { existsSync, watch as watchSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const REPO_ROOT  = path.resolve(__dirname, '..');
const SRC_DEFAULT = path.join(REPO_ROOT, 'web');

// Subpaths under web/ that are not part of the runtime and should never be
// mirrored into a project folder: generated snapshot data, a local npm
// install and its manifests.
const ARTIFACT_SUBPATHS = new Set(['snapshots', 'node_modules', 'package.json', 'package-lock.json']);

// Subpaths under web/ that are huge but worth syncing the first time.
// Watch mode skips these by default unless --include-vendor is passed,
// since they don't change during normal iteration.
const HEAVY_SUBPATHS = new Set(['vendor']);

function parseArgs(argv) {
    const args = {
        watch: false,
        target: null,
        paths: null,
        includeVendor: false,
        prune: false,
    };
    for (const a of argv) {
        if (a === '--watch') args.watch = true;
        else if (a === '--include-vendor') args.includeVendor = true;
        else if (a === '--prune') args.prune = true;
        else if (a.startsWith('--target=')) {
            const target = a.slice('--target='.length).trim();
            if (!target) throw new Error('--target requires a non-empty path');
            args.target = path.resolve(target);
        }
        else if (a.startsWith('--paths=')) args.paths = a.slice('--paths='.length).split(',').map(s => s.trim()).filter(Boolean);
    }
    return args;
}

async function ensureDir(dir) {
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
}

async function maybeCopy(src, dst, stats) {
    let dstStats = null;
    if (existsSync(dst)) {
        try { dstStats = await stat(dst); } catch {}
    }
    if (
        dstStats &&
        dstStats.size === stats.size &&
        Math.floor(dstStats.mtimeMs) >= Math.floor(stats.mtimeMs)
    ) {
        return false; // up to date
    }
    await ensureDir(path.dirname(dst));
    await copyFile(src, dst);
    return true;
}

async function syncDir(srcDir, dstDir, opts, accum) {
    const entries = await readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
        const subSrc = path.join(srcDir, entry.name);
        const subDst = path.join(dstDir, entry.name);

        if (entry.isDirectory()) {
            await syncDir(subSrc, subDst, opts, accum);
        } else if (entry.isFile()) {
            const stats = await stat(subSrc);
            const copied = await maybeCopy(subSrc, subDst, stats);
            if (copied) {
                accum.copied++;
                accum.bytes += stats.size;
            } else {
                accum.skipped++;
            }
        }
    }
}

async function countFiles(dir) {
    let count = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        count += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
    }
    return count;
}

// Delete everything under dstDir that has no counterpart under srcDir.
async function pruneDir(srcDir, dstDir, accum) {
    if (!existsSync(dstDir)) return;
    for (const entry of await readdir(dstDir, { withFileTypes: true })) {
        const subSrc = path.join(srcDir, entry.name);
        const subDst = path.join(dstDir, entry.name);
        if (!existsSync(subSrc)) {
            accum.pruned += entry.isDirectory() ? await countFiles(subDst) : 1;
            await rm(subDst, { recursive: true, force: true });
        } else if (entry.isDirectory()) {
            await pruneDir(subSrc, subDst, accum);
        }
    }
}

async function syncOnce({ src, dst, paths, skipHeavy, prune = false }) {
    if (!existsSync(src)) {
        console.error(`[deploy-web] source missing: ${src}`);
        process.exit(1);
    }
    if (!existsSync(dst)) {
        console.error(`[deploy-web] target missing: ${dst}`);
        console.error('[deploy-web] refusing to create — point at an existing folder.');
        process.exit(1);
    }

    const accum = { copied: 0, skipped: 0, pruned: 0, bytes: 0 };
    const tStart = performance.now();

    const targets = paths && paths.length
        ? paths
        : (await readdir(src, { withFileTypes: true })).map(e => e.name);

    for (const name of targets) {
        if (ARTIFACT_SUBPATHS.has(name)) continue;
        if (skipHeavy && HEAVY_SUBPATHS.has(name)) continue;
        const subSrc = path.join(src, name);
        const subDst = path.join(dst, name);
        if (!existsSync(subSrc)) {
            console.warn(`[deploy-web] skip (missing in src): ${name}`);
            continue;
        }
        const sStat = await stat(subSrc);
        if (sStat.isDirectory()) {
            await syncDir(subSrc, subDst, { skipHeavy }, accum);
            if (prune) await pruneDir(subSrc, subDst, accum);
        } else if (sStat.isFile()) {
            const copied = await maybeCopy(subSrc, subDst, sStat);
            if (copied) { accum.copied++; accum.bytes += sStat.size; }
            else accum.skipped++;
        }
    }

    const ms = performance.now() - tStart;
    const fmt = (n) => n < 1024 ? `${n} B`
        : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB`
        : n < 1024 * 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB`
        : `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
    console.log(
        `[deploy-web] ${accum.copied} copied, ${accum.skipped} skipped, ` +
        (prune ? `${accum.pruned} pruned, ` : '') +
        `${fmt(accum.bytes)} in ${ms.toFixed(0)} ms` +
        (skipHeavy ? '  (skipped vendor/)' : ''),
    );
    return accum;
}

function watchMode({ src, dst, paths }) {
    if (!existsSync(src)) {
        console.error(`[deploy-web] source missing: ${src}`);
        process.exit(1);
    }
    if (!existsSync(dst)) {
        console.error(`[deploy-web] target missing: ${dst}`);
        process.exit(1);
    }

    console.log(`[deploy-web] watching ${path.relative(REPO_ROOT, src) || '.'}/`);
    console.log(`[deploy-web] target ${dst}`);
    console.log(`[deploy-web] vendor/ skipped in watch mode (use --include-vendor to include)`);

    let pending = null;

    const watcher = watchSync(src, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const norm = filename.replaceAll('\\', '/');
        // Skip heavy subtrees in watch mode entirely.
        const top = norm.split('/')[0];
        if (ARTIFACT_SUBPATHS.has(top)) return;
        if (HEAVY_SUBPATHS.has(top)) return;

        if (pending) clearTimeout(pending);
        pending = setTimeout(() => {
            pending = null;
            syncOnce({ src, dst, paths, skipHeavy: true })
                .catch((err) => console.warn(`[deploy-web] sync error: ${err.message}`));
        }, 200);
    });

    process.on('SIGINT', () => {
        watcher.close();
        if (pending) clearTimeout(pending);
        console.log('\n[deploy-web] watcher stopped');
        process.exit(0);
    });
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.target) {
        throw new Error('Refusing to deploy without an explicit --target=PATH');
    }

    if (args.watch) {
        // Initial sync (skip heavy unless explicitly included).
        await syncOnce({
            src: SRC_DEFAULT,
            dst: args.target,
            paths: args.paths,
            skipHeavy: !args.includeVendor,
            prune: args.prune,
        });
        watchMode({ src: SRC_DEFAULT, dst: args.target, paths: args.paths });
        return;
    }

    await syncOnce({
        src: SRC_DEFAULT,
        dst: args.target,
        paths: args.paths,
        skipHeavy: !args.includeVendor,
        prune: args.prune,
    });
}

main().catch((err) => { console.error('[deploy-web] fatal:', err); process.exit(1); });
