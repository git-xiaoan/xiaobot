#!/usr/bin/env node
/**
 * 一次性更新助手（脱离主进程运行）
 *
 * 由 `/update` 指令拉起，主进程随即退出，本助手接着完成：
 *
 * ```
 * 等待旧进程退出 → git pull --ff-only → 重启服务 → 等就绪标记
 *                                          ↓ 超时
 *                                      git reset --hard <prev> → 再重启
 * ```
 *
 * 为什么必须在主进程之外：
 *
 * - 拉取期间主进程若还在懒加载模块，会出现「一半旧一半新」的模块图；
 * - 主进程退出后不会再有代码能执行回滚；助手活着才能判断新版本是否真的起来。
 *
 * 健康判定不看进程存活，看框架写的 `temp/ready` 标记：配置读失败退化成默认值时
 * 进程照样活着，但 ready 不会写出来。
 *
 * 只用 node 基础模块（不加载 log4js / 框架配置），日志直接追加到
 * `data/logs/update.log`，在 pm2 模式下也能留痕。
 *
 * 参数：
 * - `--prev <sha>`   更新前的提交，回滚用
 * - `--mode pm2|proc` 谁负责把服务拉起来
 * - `--target <id>`  pm2 模式下是 pm_id；proc 模式下是旧进程 PID
 * - `--skip-pull <true>` 跳过拉取，只重启（`/restart` 用）
 * - `--health-timeout <ms>` 就绪判定超时（默认 90000，测试可调小）
 * - `--root <dir>`   项目根（省略时取本脚本的上一级，供沙盒测试注入）
 */

import { execFile, spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pull } from '../src/shared/git.js';

/** 默认项目根：本脚本位于 `<root>/scripts/` */
const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

/** 等旧进程退出的上限：需大于 pm2 的 kill_timeout */
const EXIT_TIMEOUT_MS = 30_000;
/** 判断新版本是否起来的上限 */
let HEALTH_TIMEOUT_MS = 90_000;
/** 轮询间隔 */
const POLL_MS = 500;

/** 参数在 main 里解析，但日志与状态文件需要它，因此模块级先占位 */
let ROOT = DEFAULT_ROOT;
let LOG_FILE = '';
let STATE_FILE = '';

/** 写一行日志（失败不影响流程） */
function log(line) {
    try {
        mkdirSync(path.dirname(LOG_FILE), { recursive: true });
        appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`);
    } catch {
        // 日志只是留痕，写不进去也不能中断更新
    }
}

/** 写状态文件，供运维事后核对 */
function saveState(state) {
    try {
        mkdirSync(path.dirname(STATE_FILE), { recursive: true });
        writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch {
        // 同上
    }
}

/** 解析 `--key value` 形式的参数 */
function parseArgs(argv) {
    const result = {};
    for (let index = 0; index < argv.length; index += 2) {
        const key = argv[index];
        if (!key?.startsWith('--')) continue;
        const next = argv[index + 1];
        // `--flag` 后面是另一个 `--` 或什么都不跟：视为布尔真，不能吞掉下一个参数
        if (next === undefined || next.startsWith('--')) {
            result[key.slice(2)] = true;
            index -= 1; // 抵消 for 的 += 2，让下一个 flag 从正确位置开始
        } else {
            result[key.slice(2)] = next;
        }
    }
    return result;
}

/** 进程是否还活着 */
function isAlive(pid) {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等旧进程退出（proc 模式下主进程已自行退出，这里只是确保它真的没了） */
async function waitGone(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isAlive(pid)) return true;
        await delay(POLL_MS);
    }
    return !isAlive(pid);
}

/** 执行一条命令，失败不抛 */
function exec(command, args, timeoutMs = 120_000) {
    return new Promise((resolve) => {
        execFile(command, args, { cwd: ROOT, timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
            resolve({ ok: !error, stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() });
        });
    });
}

/**
 * 把服务拉起来
 *
 * pm2 模式下走 `pm2 restart <pm_id>`：由 pm2 负责优雅停止与重新拉起，
 * `kill_timeout`、退避策略、内存重启全部继续生效。
 */
async function restart(mode, target) {
    if (mode === 'pm2') {
        const result = await exec(process.execPath, [
            path.join(ROOT, 'node_modules', 'pm2', 'bin', 'pm2'),
            'restart',
            String(target),
        ]);
        log(result.ok ? `pm2 已重启 ${target}` : `pm2 重启失败：${result.stderr || result.stdout}`);
        return result.ok;
    }

    // 输出重定向到日志文件而不是 inherit/pipe：
    // 继承父进程的管道会让拉起它的人（execFile 调用方）一直等到它退出才拿到回调
    const outFile = path.join(ROOT, 'data', 'logs', 'service.log');
    mkdirSync(path.dirname(outFile), { recursive: true });
    const fd = openSync(outFile, 'a');
    const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
        cwd: ROOT,
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
    });
    closeSync(fd);
    child.unref();
    log(`已拉起新进程 PID ${child.pid}（输出写入 data/logs/service.log）`);
    return true;
}

/**
 * 读当前就绪标记的 PID
 *
 * 重启前记下它，用于排除「旧进程自己重启后写的标记」——
 * 否则坏版本可能被误判成已就绪，永远走不到回滚。
 * @returns {number|null}
 */
function currentReadyPid() {
    try {
        const data = JSON.parse(readFileSync(path.join(ROOT, 'temp', 'ready'), 'utf8'));
        return Number.isInteger(data?.pid) ? data.pid : null;
    } catch {
        return null;
    }
}

/**
 * 等就绪标记更新到 `since` 之后
 *
 * 两道门槛：
 * 1. 时间戳不早于 `since` —— 挡掉磁盘上残留的上一轮标记；
 * 2. PID 不等于 `stalePid` —— 挡掉旧进程在重启窗口里自己写的那份。
 *
 * 格式定义在 `src/shared/ready.js`（写入端）。这里手写读取以保持零依赖，
 * 改字段时必须同步改那边的 `markReady`。
 */
async function waitReady(since, timeoutMs, stalePid = null) {
    const file = path.join(ROOT, 'temp', 'ready');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const data = JSON.parse(readFileSync(file, 'utf8'));
            if (typeof data?.at === 'number' && data.at >= since) {
                // 旧进程写的标记不算数
                if (stalePid !== null && Number(data.pid) === Number(stalePid)) {
                    await delay(POLL_MS);
                    continue;
                }
                return data;
            }
        } catch {
            // 还没写出来或正在写，继续等
        }
        await delay(POLL_MS);
    }
    return null;
}

/** 回滚到指定提交（工作区在拉取前已确认干净，reset --hard 不会丢用户改动） */
async function resetTo(sha) {
    const result = await exec('git', ['reset', '--hard', sha]);
    log(result.ok ? `已回滚到 ${sha.slice(0, 7)}` : `回滚失败：${result.stderr}`);
    return result.ok;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const prev = args.prev && args.prev !== 'unknown' ? args.prev : '';
    const mode = args.mode === 'pm2' ? 'pm2' : 'proc';
    const target = args.target ?? '';
    const skipPull = args['skip-pull'] === true || args['skip-pull'] === 'true';

    if (args.root) ROOT = path.resolve(args.root);
    LOG_FILE = path.join(ROOT, 'data', 'logs', 'update.log');
    STATE_FILE = path.join(ROOT, 'temp', 'update-state.json');
    const healthTimeout = Number(args['health-timeout']);
    if (Number.isFinite(healthTimeout) && healthTimeout > 0) HEALTH_TIMEOUT_MS = healthTimeout;

    log(`更新助手启动：mode=${mode} prev=${prev ? prev.slice(0, 7) : '(未知)'}`);
    const state = { at: new Date().toISOString(), mode, prev, result: 'running' };
    saveState(state);

    // proc 模式：主进程已自行退出，这里等它真的消失，避免两个实例争抢单实例锁
    if (mode === 'proc' && target) {
        const gone = await waitGone(Number(target), EXIT_TIMEOUT_MS);
        if (!gone) log(`旧进程 ${target} 在 ${EXIT_TIMEOUT_MS}ms 内未退出，继续执行（单实例锁会兜底）`);
    }

    const pulled = skipPull ? { ok: true, changed: true, before: '', after: '', commits: 0 } : await pull(ROOT);
    if (!pulled.ok) {
        log(`拉取失败：${pulled.reason}${pulled.detail ? `（${pulled.detail}）` : ''}`);
        state.result = 'pull-failed';
        state.reason = pulled.reason;
        saveState(state);
        // 拉取失败不能把服务晾着：proc 模式下本来就没进程了，必须拉起来；
        // pm2 模式下主进程仍在运行旧代码，什么都不做反而是对的
        if (mode === 'proc') {
            const restarted = await restart(mode, target);
            state.result = restarted ? 'pull-failed-restarted-old' : 'pull-failed-service-down';
            saveState(state);
        }
        return;
    }

    if (!pulled.changed) {
        log('已是最新，无需重启');
        state.result = 'up-to-date';
        saveState(state);
        if (mode === 'proc') {
            const restarted = await restart(mode, target);
            // 已是最新但进程没被拉起来：服务实际是停的，不能让状态文件谎报
            if (!restarted) {
                state.result = 'up-to-date-service-down';
                saveState(state);
            }
        }
        return;
    }

    log(skipPull ? '重启模式：跳过拉取' : `已拉取 ${pulled.before} → ${pulled.after}（${pulled.commits} 个提交）`);
    state.before = pulled.before;
    state.after = pulled.after;
    state.commits = pulled.commits;
    state.skipPull = skipPull;

    // 重启前记下旧进程的身份：
    // proc 模式下就是传进来的旧 PID；pm2 模式拿不到 PID，改用旧就绪标记里的那个。
    // 少了这一步，旧进程在重启窗口里自己起来写的 ready 会被误判成「新版本已就绪」。
    const stalePid = mode === 'proc' && Number(target) ? Number(target) : currentReadyPid();
    const since = Date.now();
    const started = await restart(mode, target);

    // 起都起不来就别白等健康超时：直接按失败处理（后面会走回滚）
    const ready = started ? await waitReady(since, HEALTH_TIMEOUT_MS, stalePid) : null;
    if (ready) {
        log(`新版本已就绪（PID ${ready.pid}）`);
        state.result = 'ok';
        state.pid = ready.pid;
        saveState(state);
        return;
    }

    log(started ? `新版本在 ${HEALTH_TIMEOUT_MS}ms 内未就绪，开始回滚` : '重启失败，开始回滚');
    if (!prev) {
        log('缺少回滚目标（更新前提交未知），需人工介入');
        state.result = 'failed-no-prev';
        saveState(state);
        return;
    }

    const reset = await resetTo(prev);
    if (!reset) {
        state.result = 'rollback-failed';
        saveState(state);
        return;
    }

    // 回滚后的等待同样要排除坏版本进程：它可能刚好在被杀之前写出一个较晚的标记
    const sinceRollback = Date.now();
    const restartedRollback = await restart(mode, target);
    const rolled = restartedRollback ? await waitReady(sinceRollback, HEALTH_TIMEOUT_MS, currentReadyPid()) : null;
    if (rolled) {
        log(`已回滚到 ${prev.slice(0, 7)} 并启动成功（PID ${rolled.pid}）`);
        state.result = 'rolled-back';
        state.pid = rolled.pid;
    } else {
        log('回滚后仍未就绪，需人工介入');
        state.result = 'failed';
    }
    saveState(state);
}

/**
 * 崩溃时补一个终态
 *
 * 否则状态文件会一直停在 `running`，主进程那边要等 5 分钟的僵死窗口才肯放行下一次更新。
 */
function markCrash(error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`更新助手异常：${error instanceof Error ? (error.stack ?? reason) : reason}`);
    try {
        const file = STATE_FILE || path.join(ROOT, 'temp', 'update-state.json');
        const previous = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(file, JSON.stringify({ ...previous, result: 'failed-crash', reason }, null, 2));
    } catch {
        // 状态文件都写不进去就只能靠主进程的僵死窗口兜底
    }
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        markCrash(error);
        process.exit(1);
    });
