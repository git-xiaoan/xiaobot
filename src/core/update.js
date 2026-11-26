import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { check } from '../shared/git.js';
import { ROOT, TEMP_DIR } from '../shared/paths.js';
import { logger } from '../shared/logger/logger.js';

/**
 * 框架自更新
 *
 * 代码变了就必须重启，而重启与回滚都不能交给「即将被杀的进程」做，因此这里只做两件事：
 * 探测（是否有新提交）与拉起更新助手。
 * 真正的拉取 / 重启 / 健康校验 / 回滚在 `scripts/update.js`（脱离主进程）里完成。
 *
 * 插件更新是另一条路径（拉取后蓝绿重载即可，不必重启进程），见 `core/plugin/update.js`。
 */

/** 更新助手脚本位置 */
const HELPER = fileURLToPath(new URL('../../scripts/update.js', import.meta.url));

/** 助手写的状态文件（与 `scripts/update.js` 里同一路径） */
const STATE_FILE = path.join(TEMP_DIR, 'update-state.json');

/** 「进行中」的容忍窗口：助手崩溃后过了这么久就允许重新触发 */
const RUNNING_STALE_MS = 5 * 60_000;

/**
 * 是否已有更新任务在进行中
 *
 * pm2 模式下主进程不会退出，`/update` 完成后它仍在运行；若用户再敲一次，
 * 就会在第一个助手还没拉完时拉起第二个 —— 两个助手并发 pull 同一仓库，
 * 轻则 index.lock 冲突，重则一个在回滚、另一个在拉取。
 *
 * 状态文件由助手维护（启动写 `running`，结束写终态）。助手崩溃时状态会停在
 * `running`，因此配合文件修改时间判断，超时后自动放行。
 *
 * @returns {boolean}
 */
export function isUpdating() {
    try {
        const state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
        if (state?.result !== 'running') return false;
        return Date.now() - statSync(STATE_FILE).mtimeMs < RUNNING_STALE_MS;
    } catch {
        return false;
    }
}

/**
 * 探测框架是否有更新
 *
 * 只 `git fetch` 并比较落后多少个提交，**不改工作区、不重启**。
 * 由调用方把结果回复给用户，再决定是否拉起更新助手。
 *
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string, changed?: boolean, commits?: number,
 *   prev?: string, summary: string }>}
 */
export async function checkFrame(options = {}) {
    logger.info('正在检查框架更新…');
    const result = await check(ROOT, options);

    if (!result.ok) {
        logger.error(`框架更新检查失败: ${result.reason}${result.detail ? `（${result.detail}）` : ''}`);
        return { ok: false, reason: result.reason, summary: failureText('框架', result) };
    }

    if (!result.changed) {
        logger.info(`框架已是最新（${result.branch}）`);
        return { ok: true, changed: false, commits: 0, prev: result.head, summary: `框架已是最新（${result.branch}）` };
    }

    logger.info(`框架有 ${result.behind} 个提交待更新（${result.branch}）`);
    return {
        ok: true,
        changed: true,
        commits: result.behind,
        prev: result.head,
        summary: `框架有 ${result.behind} 个提交待更新（${result.branch}）`,
    };
}

/**
 * 拉起更新助手
 *
 * 助手完全脱离本进程（`detached` + `unref`），主进程退出后它继续完成
 * 拉取 → 重启 → 就绪校验 → 必要时回滚。
 *
 * pm2 模式下把 `pm_id` 交给助手，让它用 `pm2 restart` 走守护方的优雅重启；
 * 否则助手自己 spawn 新进程。
 *
 * `skipPull` 用于 `/restart`：跳过拉取，只重启与就绪校验。
 *
 * @param {{ prev?: string, commits?: number, skipPull?: boolean }} [options]
 * @returns {{ mode: 'pm2' | 'proc', pid: number | null }}
 */
export function startUpdater(options = {}) {
    const pmId = process.env.pm_id;
    const mode = pmId !== undefined ? 'pm2' : 'proc';
    const target = mode === 'pm2' ? String(pmId) : String(process.pid);

    const args = [HELPER, '--prev', options.prev || 'unknown', '--mode', mode, '--target', target];
    if (options.skipPull) args.push('--skip-pull', 'true');

    const child = spawn(process.execPath, args, {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
    });
    child.unref();

    const action = options.skipPull ? '重启助手' : '更新助手';
    logger.info(`已拉起${action}（PID ${child.pid}，mode=${mode}，${options.commits ?? 0} 个提交待更新）`);
    return { mode, pid: child.pid ?? null };
}

/** 失败文案（回复给用户看的那一行） */
function failureText(label, result) {
    return `${label}更新失败：${result.reason}${result.detail ? `（${result.detail}）` : ''}`;
}
