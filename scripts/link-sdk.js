#!/usr/bin/env node
/**
 * 建立 `xiaobot` 自引用链接
 *
 * 插件通过 `import { Plugin } from 'xiaobot/sdk'` 引用框架 SDK，
 * 但 pnpm workspace 只认识 `plugins/**` 下的包，不会把根包链接进 node_modules。
 * 这里补一个软链接，使裸标识符在插件目录下可解析。
 *
 * 幂等：已存在则跳过；在不支持符号链接的环境下只告警。
 */
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const linkPath = path.join(root, 'node_modules', 'xiaobot');

if (existsSync(linkPath)) {
    console.log('[link-sdk] 已存在，跳过');
    process.exit(0);
}

try {
    mkdirSync(path.dirname(linkPath), { recursive: true });
    symlinkSync(root, linkPath, 'junction');
    console.log('[link-sdk] 已创建 node_modules/xiaobot → 项目根目录');
} catch (error) {
    console.warn(`[link-sdk] 创建软链接失败: ${error.message}`);
    console.warn('[link-sdk] 插件将无法使用 xiaobot/sdk 裸导入，可改用相对路径。');
}
