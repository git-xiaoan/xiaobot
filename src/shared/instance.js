/**
 * 单实例守卫
 *
 * 同一项目被重复启动时（手滑跑两次 `pnpm app`、pm2 正在重启，
 * 或上一个进程还没退干净），新进程会**无条件终止所有同类旧进程**再继续启动。
 * 否则多个实例会同时抢账号连接、重复处理消息。
 *
 * 旧进程的来源是 `temp/xiaobot.pid` 里的 **PID 列表**：每个实例启动时登记自己，
 * 因此同时跑起多个时它们都记在里面，下一次启动能一次清空，不只是最后一个。
 *
 * 判据带项目根：
 * - PID 已不存在 → 上一轮异常退出，忽略
 * - PID 存在但不是本项目 → PID 被系统复用，忽略（绝不误杀）
 * - PID 存在且属于本项目 → 旧实例，先让它体面退出，不行再强杀
 *
 * 并发启动靠 `temp/xiaobot.pid.lock` 串行化「读列表 → 清旧进程 → 写自己」，
 * 否则两个实例会同时读到空列表然后都活下来。
 *
 * Windows 没有优雅信号：`taskkill /T` 对无窗口的 node 进程通常直接失败，
 * 因此失败时立刻升级为 `/F`（连带子进程一起结束）。
 */

import { execFileSync } from 'node:child_process';
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.js';
import { samePath } from './util.js';
import { logger } from './logger/logger.js';

/** 等旧进程退出的总时长（毫秒）；与 pm2 的 kill_timeout 对齐 */
const WAIT_TIMEOUT_MS = 10_000;
/** 轮询间隔（毫秒） */
const POLL_INTERVAL_MS = 200;
/** 锁文件的陈旧阈值：超过它视为上一轮死在临界区，直接抢占 */
const LOCK_STALE_MS = 30_000;
/** 抢锁的最长等待（毫秒） */
const LOCK_TIMEOUT_MS = 5_000;
/** 清旧进程的轮数上限：并发启动时可能有人正在登记，多查几轮 */
const CLEANUP_ROUNDS = 3;

/** 进程是否还活着 */
function isAlive(pid) {
    try {
        process.kill(pid, 0); // 只探测，不发信号
        return true;
    } catch (error) {
        // EPERM 表示进程存在但无权限（不是本用户的），也算活着
        return error?.code === 'EPERM';
    }
}

/**
 * 全平台发送终止信号
 *
 * Windows 上 Node 不能给别的进程发优雅信号；`taskkill /T` 对无窗口的 node
 * 进程往往直接失败，因此失败时立刻升级为 `/F`（连带子进程一起结束）。
 * 代价是无法走 `SIGTERM` 那套优雅退出，属平台限制。
 * @param {number} pid
 * @param {boolean} force 是否直接强杀
 */
function terminate(pid, force = false) {
    if (process.platform === 'win32') {
        const args = ['/PID', String(pid), '/T'];
        if (force) {
            execFileSync('taskkill', [...args, '/F'], { stdio: 'ignore' });
            return;
        }
        try {
            execFileSync('taskkill', args, { stdio: 'ignore' });
            return;
        } catch {
            execFileSync('taskkill', [...args, '/F'], { stdio: 'ignore' });
            return;
        }
    }
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
}

/**
 * 单实例锁
 *
 * `acquire()` 在启动阶段调用，`release()` 在退出时调用。
 */
export class Instance {
    /** @type {string} */
    #file;
    /** 是否已持有 */
    #held = false;

    /**
     * @param {string} [file] PID 文件位置；默认 `temp/xiaobot.pid`
     */
    constructor(file) {
        this.#file = file ?? path.join(ROOT, 'temp', 'xiaobot.pid');
    }

    /** PID 文件位置 */
    get file() {
        return this.#file;
    }

    /**
     * 取得实例锁：清空所有同类旧进程后登记自己
     *
     * 终止失败不阻断启动（只告警），让运维能看到问题而不是启动直接失败。
     * @param {{ enabled?: boolean, timeoutMs?: number }} [options]
     * @returns {Promise<{ killed: number[] }>} 被终止的旧 PID 列表
     */
    async acquire(options = {}) {
        if (options.enabled === false) return { killed: [] };
        const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS;

        const lockFile = await this.#lock();
        try {
            /** @type {number[]} */
            const killed = [];
            // 多轮：并发启动时对方可能刚登记进来，清完再查一次
            for (let round = 0; round < CLEANUP_ROUNDS; round += 1) {
                const others = this.#liveOthers();
                if (!others.length) break;
                for (const pid of others) {
                    logger.warn(`发现同类实例正在运行（PID ${pid}），正在关闭它`);
                }
                await this.#killAll(others, timeoutMs);
                killed.push(...others);
            }

            this.#write();
            this.#held = true;
            return { killed };
        } finally {
            if (lockFile) rmSync(lockFile, { force: true });
        }
    }

    /** 释放锁：只删自己写的那份 */
    release() {
        if (!this.#held) return;
        this.#held = false;
        try {
            const current = this.#read();
            if (current.some((entry) => entry.pid === process.pid)) rmSync(this.#file, { force: true });
        } catch {
            // 退出阶段不因清理失败而报错
        }
    }

    /**
     * 登记表里仍然活着的同类 PID（排除自己）
     * @returns {number[]}
     */
    #liveOthers() {
        return (
            this.#read()
                // `samePath` 对空值一律判不等：缺 root 字段的条目不会被误当成本项目
                .filter((entry) => samePath(entry.root, ROOT) && entry.pid !== process.pid && isAlive(entry.pid))
                .map((entry) => entry.pid)
        );
    }

    /**
     * 终止一组旧进程并等待全部退出
     * @param {number[]} pids
     * @param {number} timeoutMs
     */
    async #killAll(pids, timeoutMs) {
        for (const pid of pids) {
            try {
                terminate(pid, false);
            } catch (error) {
                logger.warn(`终止旧实例失败（PID ${pid}）: ${error.message}`);
            }
        }

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const alive = pids.filter((pid) => isAlive(pid));
            if (!alive.length) {
                logger.info(`旧实例已退出（PID ${pids.join(', ')}）`);
                return;
            }
            await delay(POLL_INTERVAL_MS);
        }

        const stubborn = pids.filter((pid) => isAlive(pid));
        if (!stubborn.length) return;
        logger.warn(`旧实例在 ${timeoutMs}ms 内未退出，强制结束（PID ${stubborn.join(', ')}）`);
        for (const pid of stubborn) {
            try {
                terminate(pid, true);
            } catch (error) {
                logger.warn(`强制终止旧实例失败（PID ${pid}）: ${error.message}`);
            }
        }
    }

    /**
     * 抢临界区锁
     *
     * 用独占创建（`wx`）实现；抢不到就轮询等待。抢不到也不阻断启动，
     * 只是少了并发保护 —— 启动失败比重复进程更糟。
     * @returns {Promise<string | null>} 锁文件路径；null 表示未能持锁
     */
    async #lock() {
        const lockFile = `${this.#file}.lock`;
        mkdirSync(path.dirname(lockFile), { recursive: true });
        const deadline = Date.now() + LOCK_TIMEOUT_MS;

        while (Date.now() < deadline) {
            try {
                closeSync(openSync(lockFile, 'wx'));
                return lockFile;
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                // 上一轮死在临界区会留下陈旧锁：超时后直接抢占
                try {
                    if (Date.now() - statSync(lockFile).mtimeMs > LOCK_STALE_MS) unlinkSync(lockFile);
                } catch {
                    // 已被别人清掉
                }
                await delay(50);
            }
        }
        logger.warn('未能取得单实例锁，跳过并发保护继续启动');
        return null;
    }

    /**
     * 读 PID 列表；不存在、结构不对或损坏返回空数组
     * @returns {Array<{ pid: number, root: string, startedAt: string }>}
     */
    #read() {
        if (!existsSync(this.#file)) return [];
        try {
            const data = JSON.parse(readFileSync(this.#file, 'utf8'));
            if (!Array.isArray(data)) return [];
            return data
                .map((entry) => ({
                    pid: Number(entry?.pid),
                    root: String(entry?.root ?? ''),
                    startedAt: String(entry?.startedAt ?? ''),
                }))
                .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
        } catch {
            return [];
        }
    }

    /** 写登记表：只留自己（旧进程此时都已清空） */
    #write() {
        mkdirSync(path.dirname(this.#file), { recursive: true });
        writeFileSync(
            this.#file,
            JSON.stringify([{ pid: process.pid, root: ROOT, startedAt: new Date().toISOString() }])
        );
    }
}

/** 等待 */
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
