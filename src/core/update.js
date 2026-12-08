import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { behind, pull, stash } from '../shared/git.js';
import { ROOT, TEMP_DIR } from '../shared/paths.js';
import { messageOf } from '../shared/util.js';
import { logger } from '../shared/logger/logger.js';

/**
 * 框架自更新
 *
 * 拉取在主进程内完成：失败能直接回复用户，进程不必退出。
 * 代码到手后：
 *
 * - pm2 后台运行：交给脱离主进程的 `scripts/update.js` —— 由 pm2 重启、
 *   校验就绪、起不来则回滚，这些都不能由「即将被杀的进程」做；
 * - 前台运行（开发/调试）：不自动重启，写终态并提示手动重启（见 `finishUpdate`）。
 *
 * 插件更新是另一条路径（拉取后蓝绿重载即可，不必重启进程），见 `core/plugin/update.js`。
 */

/** 重启助手脚本位置 */
const HELPER = fileURLToPath(new URL('../../scripts/update.js', import.meta.url));

/** 状态文件（拉取端写、助手接力写，路径与 `scripts/update.js` 一致） */
const STATE_FILE = path.join(TEMP_DIR, 'update-state.json');

/** 「进行中」的容忍窗口：拉取或助手中途崩溃，过了这么久就允许重新触发 */
const RUNNING_STALE_MS = 5 * 60_000;

/**
 * 是否已有更新任务在进行中
 *
 * pm2 模式下主进程不会退出，`/update` 完成后它仍在运行；若用户再敲一次，
 * 就会作废正在进行的拉取或回滚，把仓库丢在中间态。
 *
 * 状态文件由拉取端与重启助手共同维护（开始写 `running`，结束写终态）。
 * 进程崩溃时状态会停在 `running`，因此配合文件修改时间判断，超时后自动放行。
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
 * 写状态文件
 *
 * 拉取已改在主进程内做，重启助手要等拉取结束才启动：这段窗口里状态必须已经是
 * `running`，否则别人敲 `/restart` 会以为没有更新在跑，把正在拉取的进程重启掉。
 * @param {Record<string, any>} patch
 */
function writeState(patch) {
    try {
        mkdirSync(TEMP_DIR, { recursive: true });
        writeFileSync(STATE_FILE, JSON.stringify({ at: new Date().toISOString(), ...patch }, null, 2));
    } catch {
        // 写不进去只会退化成「没有跳进程互斥」，不阻断更新
    }
}

/**
 * 结束更新流程但不重启（前台 / 调试运行）
 *
 * 状态文件不能停在 `running`：那会让后续 `/update`、`/restart` 被挡住 5 分钟。
 * 代码已经在磁盘上，旧进程继续用内存里的旧代码，等用户手动重启。
 * @param {{ commits?: number }} [options] 本次更新了多少提交，便于事后核对
 */
export function finishUpdate(options = {}) {
    writeState({ result: 'updated', commits: Number(options.commits) || 0, restart: 'manual' });
}

/**
 * 拉取框架更新
 *
 * 在主进程内拉取：失败（网络、分叉、工作区脏）直接回复用户，进程继续运行不动。
 * `--ff-only` 保证要么整体快进、要么直接拒绝，不会把工作区改成半新半旧。
 *
 * 返回 `changed: true` 时磁盘已是新代码、内存仍是旧代码：调用方应尽快让位重启，
 * 这之后不要再触发新的模块加载。前台运行可以不重启，但要写终态（`finishUpdate`）。
 *
 * `force` 为真时（`/update -f`）先探一次远端：确实有提交才把工作区改动
 * stash 备份再拉取。没拉到东西就不该挪走用户改动。
 *
 * @param {{ timeoutMs?: number, force?: boolean, probe?: Function, backup?: Function }} [options]
 *   `probe` / `backup` 可注入，供测试替换
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, changed?: boolean,
 *   commits?: number, prev?: string, stashed?: boolean, summary: string }>}
 */
export async function pullFrame(options = {}) {
    logger.info('正在拉取更新......');
    // 先占位：拉取期间必须显示 running，否则 /restart 会把拉取到一半的进程重启掉
    writeState({ result: 'running' });

    const probe = options.probe ?? behind;
    const backup = options.backup ?? stash;

    // 强制更新：先问「值不值得动用户改动」
    let stashed = false;
    if (options.force) {
        const ahead = await probe(ROOT, options);
        if (!ahead.ok) {
            const text = failureText(ahead);
            logger.error(text);
            writeState({ result: 'pull-failed', reason: ahead.reason });
            return { ok: false, reason: ahead.reason, detail: ahead.detail, summary: text };
        }

        if (!ahead.changed) {
            // 远端没有新提交：工作区原样不动
            logger.info(`已是最新（${ahead.branch}）`);
            writeState({ result: 'up-to-date' });
            return {
                ok: true,
                changed: false,
                commits: 0,
                prev: ahead.head,
                stashed: false,
                summary: `已是最新（${ahead.branch}）`,
            };
        }

        const saved = await backup(ROOT);
        if (!saved.ok) {
            const text = failureText(saved);
            logger.error(text);
            writeState({ result: 'pull-failed', reason: saved.reason });
            return { ok: false, reason: saved.reason, detail: saved.detail, summary: text };
        }
        stashed = saved.created === true;
        logger.info(stashed ? '本地改动已备份到 stash' : '工作区没有改动，无需备份');
    }

    const result = await pull(ROOT, options);

    if (!result.ok) {
        const text = failureText(result);
        logger.error(text);
        writeState({ result: 'pull-failed', reason: result.reason });
        return { ok: false, reason: result.reason, detail: result.detail, stashed, summary: text };
    }

    if (!result.changed) {
        logger.info(`已是最新（${result.branch}）`);
        writeState({ result: 'up-to-date' });
        return {
            ok: true,
            changed: false,
            commits: 0,
            prev: result.beforeSha,
            stashed,
            summary: `已是最新（${result.branch}）`,
        };
    }

    // 后面交给重启助手，状态继续停在 running

    logger.info(`共 ${result.commits} 个提交待更新（${result.branch}）`);
    return {
        ok: true,
        changed: true,
        commits: result.commits,
        // 回滚目标：拉取前的 HEAD（完整 SHA，短 SHA 在超大仓库可能歧义）
        prev: result.beforeSha,
        stashed,
        summary: `共 ${result.commits} 个提交待更新（${result.branch}）`,
    };
}

/**
 * 取触发位置，供重启后的新进程在原处播报
 *
 * 群里敲的就回群里，私聊敲的就回私聊。位置直接用框架的会话键（`group-mock-10001`），
 * 不拆成 scope/id/guildId 三段——那个格式框架已有解析器，助手只需原样带回。
 * @param {any} session - 指令会话（带 account / event）
 * @returns {{ accountId: string, sessionKey: string } | null}
 */
export function notifyOf(session) {
    const accountId = session?.account?.id;
    const sessionKey = session?.event?.session?.key;
    if (!accountId || !sessionKey) return null;
    return { accountId: String(accountId), sessionKey: String(sessionKey) };
}

/**
 * 拉起重启助手
 *
 * 助手 `detached` + `unref` 脱离本进程，主进程退出后它继续完成
 * 重启 → 就绪校验 → 必要时回滚。拉取已由 `pullFrame` 在主进程内做完。
 * pm2 模式下交 `pm_id` 给助手走守护方的优雅重启，否则自己 spawn 新进程。
 *
 * `commits` 只用于重启后的播报文案（有提交说「更新成功」，没提交说「重启完成」）。
 * `notify` 是「重启后在何处播报」：`{ accountId, sessionKey }`。旧进程即将被杀，
 * 只能把它交给助手写进状态，由新进程醒来后发送。
 *
 * @param {{ prev?: string, commits?: number,
 *   notify?: {accountId: string, sessionKey: string}|null }} [options]
 * @returns {{ mode: 'pm2' | 'proc', pid: number | null }}
 */
export function startUpdater(options = {}) {
    const pmId = process.env.pm_id;
    const mode = pmId !== undefined ? 'pm2' : 'proc';
    const target = mode === 'pm2' ? String(pmId) : String(process.pid);

    const args = [HELPER, '--prev', options.prev || 'unknown', '--mode', mode, '--target', target];
    if (options.commits) args.push('--commits', String(options.commits));
    if (options.notify) {
        // spawn 用参数数组直接传给子进程，不经过 shell，值原样传即可
        args.push('--notify-account', options.notify.accountId);
        args.push('--notify-session', options.notify.sessionKey);
    }

    const child = spawn(process.execPath, args, {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
    });
    // spawn 失败是异步事件：不监听就是未捕获异常，会直接打崩内核进程
    child.on('error', (error) => {
        logger.error(`拉起重启助手失败: ${messageOf(error)}`);
    });
    child.unref();

    const action = options.commits ? '更新' : '重启';
    logger.info(`已拉起${action}助手（PID ${child.pid}，mode=${mode}，${options.commits ?? 0} 个提交待更新）`);
    return { mode, pid: child.pid ?? null };
}

/** 失败文案（回复给用户看的那一行） */
function failureText(result) {
    return `更新失败：${result.reason}${result.detail ? `（${result.detail}）` : ''}`;
}
