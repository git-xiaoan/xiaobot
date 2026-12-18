import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from './logger/logger.js';

/** 安装超时（毫秒）：网络慢时不至于挂死 */
const INSTALL_TIMEOUT_MS = 300_000;

/**
 * 调起 pnpm 的命令行
 *
 * npm 全局装的 pnpm 在 Windows 只有 `.cmd`，`execFile` 直接 spawn 会被 Node
 * 以 `EINVAL` 拒绝（CVE-2024-27980 后禁止直接拉起批处理），只能走 shell。
 */
const PNPM = 'pnpm';

/**
 * 依赖清单里是否有运行时依赖
 *
 * 只有 `dependencies` / `optionalDependencies` 才影响运行时；
 * 纯 `devDependencies`（如 prettier）不必安装。
 *
 * @param {string} dir 包含 `package.json` 的目录
 * @returns {boolean}
 */
export function hasRuntimeDeps(dir) {
    const manifest = path.join(dir, 'package.json');
    if (!existsSync(manifest)) return false;
    try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
        for (const field of ['dependencies', 'optionalDependencies']) {
            if (pkg[field] && Object.keys(pkg[field]).length) return true;
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * 安装目录下的依赖
 *
 * 拉取后调用：新版本可能增删包，不装就 `ERR_MODULE_NOT_FOUND`。
 * 失败不抛异常，由调用方决定回滚还是跳过。
 *
 * @param {string} dir 仓库/插件根目录
 * @param {{ timeoutMs?: number, registry?: string }} [options]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, timeout?: boolean, reason?: string, detail?: string }>}
 */
export function installDeps(dir, options = {}) {
    if (!hasRuntimeDeps(dir)) return Promise.resolve({ ok: true, skipped: true });

    const args = ['install'];
    // 插件无 workspace 与 lockfile：有 lockfile 才用冻结模式
    if (existsSync(path.join(dir, 'pnpm-lock.yaml')) || existsSync(path.join(dir, 'package-lock.json'))) {
        args.push('--frozen-lockfile');
    }

    return new Promise((resolve) => {
        exec(
            [PNPM, ...args].join(' '),
            { cwd: dir, timeout: options.timeoutMs ?? INSTALL_TIMEOUT_MS, windowsHide: true },
            (error, stdout, stderr) => {
                if (!error) {
                    resolve({ ok: true });
                    return;
                }
                // 超时时 stderr 为空，只能靠 killed 判断；单列原因便于上层记日志
                if (error.killed) {
                    const seconds = Math.round((options.timeoutMs ?? INSTALL_TIMEOUT_MS) / 1000);
                    resolve({ ok: false, timeout: true, reason: '依赖安装超时', detail: `${seconds}s 内未完成` });
                    return;
                }
                // 命令根本没跑起来时 stderr 是空的，只有 message 里有原因
                const text = String(stderr || stdout || error.message || '').trim();
                resolve({ ok: false, reason: '依赖安装失败', detail: firstLine(text) });
            }
        );
    });
}

/**
 * 为新增插件安装运行时依赖
 *
 * 有 `dependencies` / `optionalDependencies` 的插件跑 `pnpm install`；
 * 没有依赖时 `installDeps` 直接跳过。安装失败只记日志，不影响插件注册与启动：
 * 缺包由插件加载时报错，框架只负责管理插件线程。
 *
 * @param {any[]} manifests 新增插件清单
 * @param {(dir: string) => Promise<{ ok: boolean, skipped?: boolean, timeout?: boolean, reason?: string, detail?: string }>} [install] 可注入，供测试
 * @returns {Promise<void>}
 */
export async function installNewDeps(manifests, install = installDeps) {
    for (const manifest of manifests) {
        const result = await install(manifest.dir);
        if (result.ok) {
            if (!result.skipped) logger.info(`插件 ${manifest.id} 依赖安装完成`);
            continue;
        }
        if (result.timeout) {
            logger.error(`插件 ${manifest.id} 依赖安装超时: ${result.detail}`);
        } else {
            logger.error(`插件 ${manifest.id} 依赖安装失败: ${result.detail || result.reason}`);
        }
    }
}

/**
 * 从 pnpm 输出里挑一行最能说明原因的
 *
 * pnpm 第一行只有错误码（`Error: ERR_PNPM_FETCH_404`），中间是缩进的结构化信息。
 * 优先取带 `Failed to` / `is not in the npm registry` 的那行，其次取第一个非错误码行。
 * @param {string} text
 */
function firstLine(text) {
    const lines = String(text ?? '')
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean);
    const useful = lines.find((line) => /Failed to|is not in the npm registry|ERR_PNPM_[A-Z_]+:/.test(line));
    if (useful) return useful.replace(/^[×╰─▶\s]+/, '');
    return lines[1] ?? lines[0] ?? '';
}
