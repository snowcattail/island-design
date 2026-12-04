#!/usr/bin/env node
/**
 * 校验构建产物里没有被打包进去的 peer 依赖（react / react-dom / classnames）。
 *
 * 为什么需要：peer 依赖一旦漏了 external，Rollup 会把它打进产物 —— 字符串数组
 * 只做精确匹配，`react-dom/client` 这类子路径入口极易漏掉。被打进去的旧版
 * `react-dom/client` 会去写**消费者** react-dom 的
 * `__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.usingClientEntryPoint`，
 * 而 React 19 已移除该字段 → 消费方调用 `Notification.success()` 时抛
 * `TypeError: Cannot set properties of undefined (setting 'usingClientEntryPoint')`（issue #78）。
 *
 * 组件包内置 hooks 和 tokens，发布产物必须能脱离这两个 workspace 包使用。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { resolve, relative } from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(__dirname, '..');
const PACKAGE_DIR = resolve(ROOT, 'packages/components');
const DIST = resolve(PACKAGE_DIR, 'dist');

const FORBIDDEN = ['react', 'react-dom', 'classnames'];

if (!existsSync(DIST)) {
    console.error('[check:bundle] 找不到 packages/components/dist/ —— 请先运行 npm run build');
    process.exit(1);
}

/** 递归收集 dist 下的 node_modules 顶层包名（被打进产物的依赖） */
const collectBundled = (dir) => {
    const found = new Set();
    const nm = resolve(dir, 'node_modules');
    if (!existsSync(nm)) return found;
    const walk = (d) => {
        let entries;
        try {
            entries = readdirSync(d);
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry === '.bin') continue;
            const full = resolve(d, entry);
            let st;
            try {
                st = statSync(full);
            } catch {
                continue;
            }
            if (st.isDirectory()) walk(full);
        }
    };
    walk(nm);
    // node_modules/<pkg> 即顶层包名
    let entries;
    try {
        entries = readdirSync(nm);
    } catch {
        return found;
    }
    for (const entry of entries) {
        if (entry === '.bin') continue;
        const full = resolve(nm, entry);
        try {
            if (statSync(full).isDirectory()) found.add(entry);
        } catch {
            /* noop */
        }
    }
    return found;
};

const violations = [];
for (const out of ['es', 'cjs']) {
    const dir = resolve(DIST, out);
    if (!existsSync(dir)) continue;
    const bundled = collectBundled(dir);
    for (const pkg of FORBIDDEN) {
        if (bundled.has(pkg)) {
            violations.push(`${relative(ROOT, dir)}/node_modules/${pkg}`);
        }
    }
}

// 另一条兜底：产物里不该出现 React 19 已移除的内部字段
const needle = 'usingClientEntryPoint';
const scanDir = (dir, hits) => {
    let entries;
    try {
        entries = readdirSync(dir);
    } catch {
        return hits;
    }
    for (const entry of entries) {
        const full = resolve(dir, entry);
        let st;
        try {
            st = statSync(full);
        } catch {
            continue;
        }
        if (st.isDirectory()) scanDir(full, hits);
        else if (/\.(js|cjs|mjs)$/.test(entry)) {
            try {
                if (readFileSync(full, 'utf8').includes(needle)) hits.push(relative(ROOT, full));
            } catch {
                /* noop */
            }
        }
    }
    return hits;
};

const stale = [];
for (const out of ['es', 'cjs']) {
    const dir = resolve(DIST, out);
    if (existsSync(dir)) scanDir(dir, stale);
}

// 产物 JS 里不能出现文件式导入（.css / .less / .svg …）：
// Node 解析 ESM / CJS 时不认这些扩展名，命中就直接抛 ERR_UNKNOWN_FILE_EXTENSION
// 或把 CSS 当 JS 解析的 SyntaxError —— 整个包在纯 Node 里就加载不了（SSR 同样中招）。
// 样式统一走 `@snowcattail/island-design/style`，场景图用 new URL(..., import.meta.url) 引用。
const fileImports = [];
const workspaceReferences = [];
const workspacePackage = /@island-design\/(?:hooks|tokens)(?=\/|["'\s)]|$)/;
const scanImports = (dir) => {
    let entries;
    try {
        entries = readdirSync(dir);
    } catch {
        return;
    }
    for (const entry of entries) {
        const full = resolve(dir, entry);
        let st;
        try {
            st = statSync(full);
        } catch {
            continue;
        }
        if (st.isDirectory()) scanImports(full);
        else if (/\.(js|cjs|mjs|css|ts)$/.test(entry)) {
            let text;
            try {
                text = readFileSync(full, 'utf8');
            } catch {
                continue;
            }
            const workspaceReference = text.match(workspacePackage);
            if (workspaceReference) {
                workspaceReferences.push(`${relative(ROOT, full)} → ${workspaceReference[0]}`);
            }
            if (!/\.(js|cjs|mjs)$/.test(entry)) continue;
            const re =
                /(?:from\s*|import\s*|require\s*\(\s*)["'](\.[^"']+\.(?:css|less|sass|scss|svg|png|jpe?g|webp|gif))["']/g;
            for (const m of text.matchAll(re)) {
                fileImports.push(`${relative(ROOT, full)} → ${m[1]}`);
            }
        }
    }
};
scanImports(DIST);

const manifest = JSON.parse(readFileSync(resolve(PACKAGE_DIR, 'package.json'), 'utf8'));
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        if (workspacePackage.test(name) || version.startsWith('file:')) {
            workspaceReferences.push(`package.json → ${field}.${name} (${version})`);
        }
    }
}

const hookEntries = ['es/hooks/src/index.js', 'cjs/hooks/src/index.cjs', 'types/hooks/src/index.d.ts'];
const missingWorkspaceArtifacts = hookEntries.filter((file) => !existsSync(resolve(DIST, file)));
const stylesheet = resolve(DIST, 'index.css');
if (!existsSync(stylesheet) || !/--island-primary-color\s*:/.test(readFileSync(stylesheet, 'utf8'))) {
    missingWorkspaceArtifacts.push('index.css (--island-primary-color)');
}

if (
    violations.length ||
    stale.length ||
    fileImports.length ||
    workspaceReferences.length ||
    missingWorkspaceArtifacts.length
) {
    if (violations.length > 0 || stale.length > 0) {
        console.error('[check:bundle] ✗ 产物里出现了不该被打包进去的 peer 依赖');
        for (const v of violations) console.error(`  · ${v}`);
        for (const s of stale) console.error(`  · ${s}（含 React 19 已移除的 ${needle}）`);
        console.error('  → 修 vite.config.ts 的 rollupOptions.external，让 peer 依赖及其子路径保持 external');
    }
    if (fileImports.length > 0) {
        console.error('[check:bundle] ✗ 产物 JS 里出现了文件式导入，Node 加载不了');
        for (const f of fileImports) console.error(`  · ${f}`);
        console.error(
            '  → 样式走 `@snowcattail/island-design/style`；图片用 new URL(..., import.meta.url) 引用，不产生模块依赖'
        );
    }
    if (workspaceReferences.length > 0) {
        console.error('[check:bundle] ✗ 组件包含有工作区依赖引用');
        for (const reference of workspaceReferences) console.error(`  · ${reference}`);
    }
    if (missingWorkspaceArtifacts.length > 0) {
        console.error('[check:bundle] ✗ 组件包缺少 hooks 或 tokens 产物');
        for (const file of missingWorkspaceArtifacts) console.error(`  · ${file}`);
    }
    process.exit(1);
}

console.log('[check:bundle] ✓ 产物里没有被打包进去的 peer 依赖（react / react-dom / classnames）');
console.log('[check:bundle] ✓ 产物 JS 里没有文件式导入（纯 Node / SSR 可加载）');
console.log('[check:bundle] ✓ hooks 和 tokens 产物已内置，组件包没有工作区依赖引用');
