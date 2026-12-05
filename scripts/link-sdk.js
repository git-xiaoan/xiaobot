#!/usr/bin/env node
/**
 * 为插件准备 `xiaobot/sdk` 的解析入口
 *
 * 插件源码写 `import { Plugin } from 'xiaobot/sdk'`，但 pnpm workspace 排除了
 * `plugins`（见 pnpm-workspace.yaml），不会替插件安装任何依赖，
 * 因此需要手工造一个能解析这个裸标识符的 `xiaobot` 包。
 *
 * ## 不能把整个项目根链接成 node_modules/xiaobot
 *
 * 这样做会形成 **自引用**：`node_modules/xiaobot` → 项目根 → 根里又有
 * `node_modules/xiaobot` → …… 任何递归遍历（文件监视、备份打包、扫描器）
 * 都会走成无限深。tsserver 起不来、tar 卡死都属于这一类。
 *
 * ## 垫片包：只暴露 `sdk/`
 *
 * ```
 * node_modules/xiaobot/
 *   package.json        由根 package.json 派生（name / type / exports）
 *   sdk/ ──────────────► <root>/sdk        （junction）
 * ```
 *
 * `sdk/index.js` 里的 `../src/…` 由 Node 按真实路径解析到 `<root>/src`，
 * 不必再链 `src`。链接深度只有一层，不会自引用。
 *
 * ## 只建在项目根
 *
 * `plugins/<插件>/` 的父目录就是根，Node 逐级向上找 `node_modules` 时
 * 自然会命中根里那一份，插件不需要自己那份。
 *
 * 公开面只有根 `package.json` 一处真源；垫片里的清单是派生产物，
 * 改了根清单重跑本脚本即可同步。
 *
 * 幂等：链接已存在则跳过；垫片清单内容不一致则重写。
 */
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    rmdirSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 真实包的清单，垫片据此派生 */
const MANIFEST = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

/**
 * 垫片包清单
 *
 * 从真实包的 `package.json` **派生**，不手写第二份：两处各抄一遍 exports
 * 必然漂移，改一处忘另一处就是「运行时能跑、编辑器跳不过去」这类难查的问题。
 *
 * 为什么垫片也必须声明 exports：ESM 不做目录索引解析，
 * 只把 `sdk/` 链进来而不写 exports，`import 'xiaobot/sdk'` 会报
 * `ERR_UNSUPPORTED_DIR_IMPORT`。
 *
 * @param {Object} manifest - 项目根的 package.json 内容
 * @returns {string} 垫片 package.json 文本
 */
function shimOf(manifest) {
    return `${JSON.stringify(
        {
            name: manifest.name,
            private: true,
            type: manifest.type,
            exports: manifest.exports,
        },
        null,
        4
    )}\n`;
}

/** 本次改动项，用于结尾汇总 */
const changed = [];

/**
 * 在指定目录下准备垫片包
 * @param {string} nodeModules - 目标 `node_modules` 目录
 */
function ensureShim(nodeModules) {
    const pkgDir = path.join(nodeModules, 'xiaobot');
    const sdkLink = path.join(pkgDir, 'sdk');
    const manifest = path.join(pkgDir, 'package.json');

    // 旧版是整根 junction：与「垫片目录」互斥，先拆掉。
    // 必须用 rmdir 而不是 rm(recursive)：后者会跟进去删掉真实的项目文件
    if (existsSync(pkgDir) && lstatSync(pkgDir).isSymbolicLink()) {
        rmdirSync(pkgDir);
        changed.push(`${path.relative(root, pkgDir)}（移除旧的整根链接）`);
    }

    mkdirSync(pkgDir, { recursive: true });

    // 清单从真实包派生：内容不一致就重写，改根 package.json 后重跑一次即可同步
    const text = shimOf(MANIFEST);
    const current = existsSync(manifest) ? readFileSync(manifest, 'utf8') : null;
    if (current !== text) {
        writeFileSync(manifest, text, 'utf8');
        changed.push(path.relative(root, manifest));
    }
    if (!existsSync(sdkLink)) {
        symlinkSync(path.join(root, 'sdk'), sdkLink, 'junction');
        changed.push(`${path.relative(root, sdkLink)} → sdk/`);
    }
}

// 只建在项目根：`plugins/<插件>/` 的父目录就是根，
// Node 逐级向上查找 `node_modules` 时自然会命中这里，插件不需要自己那份。
try {
    ensureShim(path.join(root, 'node_modules'));
} catch (error) {
    console.warn(`[link-sdk] 根目录失败: ${error.message}`);
}

if (changed.length === 0) {
    console.log('[link-sdk] 全部就绪，无需改动');
} else {
    for (const item of changed) {
        console.log(`[link-sdk] ${item}`);
    }
}
