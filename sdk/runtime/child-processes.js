/**
 * 子进程托管
 *
 * 插件自己 spawn 的子进程在插件停用/卸载时必须结束，否则会留下孤儿进程：
 * 签到引擎、ffmpeg、常驻服务这类能跑几分钟的外部工具尤其明显。
 *
 * 这里做四件事，其余语义与 `node:child_process.spawn` 完全一致：
 *  1. 登记每个子进程，正常结束时自动注销；
 *  2. 插件停用/卸载时**连同子孙进程**一起结束；
 *  3. 额外挂一个 `done` Promise，省去手工拼 stdout/stderr + 退出码；
 *  4. 输出有上限，超出后只保留头尾，避免长跑进程把内存吃光。
 *
 * 不能用 `ctx.effect` 代替：`effect` 的清理只在 `dispose()`（整个卸载）时执行，
 * 插件「停用」走的是 `stop()`，不会触发它。
 *
 * @module runtime/child-processes
 */

import { execFile, spawn as spawnChild } from 'node:child_process';
import { logger } from '../../src/shared/logger/logger.js';

/** 结束子进程时等待其退出的上限，超时后放弃等待（进程可能已被系统回收） */
const KILL_TIMEOUT_MS = 3000;

/** 单个流收集的输出上限：超过后只保留头尾，中间丢弃 */
const OUTPUT_LIMIT = 512 * 1024;

/** 截断时保留开头多少字符（结尾占剩下的部分） */
const OUTPUT_HEAD = 256 * 1024;

const IS_WINDOWS = process.platform === 'win32';

/**
 * 有上限的输出缓冲
 *
 * 长跑进程（签到引擎、ffmpeg）会持续打日志，全量保留会撑爆插件线程内存。
 * 超限后保留开头与结尾，中间用一行标记替换 —— 排查通常只看头尾。
 *
 * 实现要点：**头部只固定一次，之后只更新尾部窗口**。
 * 如果每次追加都重新 slice 中间，超限后的每次写入都是 O(上限)，
 * 持续输出的进程会把插件线程吃满（5000 次追加实测约 1 秒）。
 */
class OutputBuffer {
    /** 尚未塞满上限前的完整内容 */
    #text = '';
    /** 头部：第一次超限时定格，之后不再变化 */
    #head = '';
    /** 尾部滚动窗口 */
    #tail = '';
    /** 是否已进入截断模式 */
    #truncated = false;

    /** 追加一段输出 */
    append(chunk) {
        if (!chunk) return;

        if (this.#truncated) {
            // 截断后只动尾部窗口：拼接后若超长，丢弃最旧的部分
            this.#tail += chunk;
            const keep = OUTPUT_LIMIT - OUTPUT_HEAD;
            if (this.#tail.length > keep) this.#tail = this.#tail.slice(-keep);
            return;
        }

        this.#text += chunk;
        if (this.#text.length <= OUTPUT_LIMIT) return;

        // 首次超限：定格头部，把当前内容的结尾作为尾部窗口
        const keep = OUTPUT_LIMIT - OUTPUT_HEAD;
        this.#head = this.#text.slice(0, OUTPUT_HEAD);
        this.#tail = this.#text.slice(-keep);
        this.#text = '';
        this.#truncated = true;
    }

    /** 取当前内容；发生过截断时中间带省略标记 */
    toString() {
        if (!this.#truncated) return this.#text;
        return `${this.#head}\n…输出过长，已省略中间部分…\n${this.#tail}`;
    }

    /** 是否发生过截断 */
    get truncated() {
        return this.#truncated;
    }
}

/**
 * 子进程登记表
 *
 * 一个插件线程一份，由运行时创建并挂到 `ctx.spawn`。
 */
export class ChildProcesses {
    /** @type {Set<import('node:child_process').ChildProcess>} */
    #children = new Set();

    /** 当前存活的子进程数（调试与测试用） */
    get size() {
        return this.#children.size;
    }

    /**
     * 启动子进程并登记
     *
     * 返回值是原生的 `ChildProcess`，额外带一个 `done`：
     * 收集 stdout/stderr（有上限），在进程退出时 resolve
     * `{ code, signal, stdout, stderr, truncated }`，
     * 启动失败（命令不存在）时 resolve `code: -1` —— 与 `on('error')` 对齐，不抛出。
     *
     * @param {string} command
     * @param {string[]} [args]
     * @param {import('node:child_process').SpawnOptions} [options]
     * @returns {import('node:child_process').ChildProcess & {
     *   done: Promise<{
     *     code: number,
     *     signal: string | null,
     *     stdout: string,
     *     stderr: string,
     *     truncated: boolean,
     *   }>
     * }}
     */
    spawn(command, args = [], options = {}) {
        // POSIX 上以独立进程组启动：只有这样 `kill(-pid)` 才能结束整棵树。
        // 不调用 unref：unref 会让「主进程等子进程」失效（插件 `await child.done` 可能
        // 在子进程退出前就被打断）。退出时的收尾由框架的 killAll() 负责。
        // Windows 不用 detached（它开新控制台窗口），靠 taskkill /T 处理子孙。
        const finalOptions = IS_WINDOWS ? options : { detached: true, ...options };
        const child = spawnChild(command, args, finalOptions);
        this.#children.add(child);
        child.once('close', () => this.#children.delete(child));
        child.once('error', () => this.#children.delete(child));

        const out = new OutputBuffer();
        const err = new OutputBuffer();
        child.stdout?.on('data', (chunk) => out.append(chunk.toString()));
        child.stderr?.on('data', (chunk) => err.append(chunk.toString()));

        // 两条退出路径共用同一个快照，避免一边改了另一边漏改
        const snapshot = (code, signal) => ({
            code,
            signal,
            stdout: out.toString(),
            stderr: err.toString(),
            truncated: out.truncated || err.truncated,
        });

        /** @type {Promise<{ code: number, signal: string | null, stdout: string, stderr: string, truncated: boolean }>} */
        const done = new Promise((resolve) => {
            child.once('error', (error) => {
                err.append(error.message);
                resolve(snapshot(-1, null));
            });
            child.once('close', (code, signal) => resolve(snapshot(code ?? -1, signal ?? null)));
        });

        return Object.assign(child, { done });
    }

    /**
     * 结束全部子进程并等待其退出
     *
     * 插件停用（`stop`）与卸载（`dispose`）都调用它。按**进程树**结束：
     * Python 引擎这类会再 spawn 子进程的程序，只杀直接子进程会留下孤儿。
     *
     * 单个进程结束失败只记日志，不影响其它进程；等待有上限，
     * 不会因某个进程卡死而阻塞停用流程。
     *
     * @returns {Promise<void>}
     */
    async killAll() {
        const children = [...this.#children];
        if (!children.length) return;
        // 先清空：killAll 期间新 spawn 的进程应当独立存活，不被本轮误杀
        this.#children.clear();

        // 并行结束：Windows 上每次 taskkill 都要拉起一个外部进程，
        // 串行时 20 个进程就要 1.5 秒，逼近停用超时；并行后由最慢的一个决定
        await Promise.all(children.map((child) => this.#killTree(child)));

        // 等待退出，避免插件停用后进程仍在写文件；超时即放弃
        await Promise.race([
            Promise.all(
                children.map(
                    (child) =>
                        new Promise((resolve) => {
                            if (child.exitCode !== null || child.signalCode !== null) return resolve();
                            child.once('close', () => resolve());
                        })
                )
            ),
            new Promise((resolve) => setTimeout(resolve, KILL_TIMEOUT_MS)),
        ]);
    }

    /**
     * 结束一个子进程及其子孙
     *
     * - Windows：`taskkill /T /F` 结束整棵树（`kill()` 只结束直接进程）；
     * - 其它平台：优先杀进程组（负 PID），不是组长时退回单进程 `kill`。
     *
     * 已退出的进程直接跳过。
     * @param {import('node:child_process').ChildProcess} child
     * @returns {Promise<void>}
     */
    async #killTree(child) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const pid = child.pid;
        if (!pid) return;

        if (IS_WINDOWS) {
            await new Promise((resolve) => {
                execFile('taskkill', ['/T', '/F', '/PID', String(pid)], (error) => {
                    if (!error) return resolve();
                    // taskkill 不存在或失败时退回直接 kill
                    try {
                        child.kill();
                    } catch {
                        // 进程可能已退出
                    }
                    resolve();
                });
            });
            return;
        }

        try {
            // 已以 detached 启动，子进程是进程组组长，负号一次结束整组
            process.kill(-pid, 'SIGTERM');
        } catch (error) {
            // 插件自己传了 detached: false 时不是组长，退回单进程
            try {
                child.kill('SIGTERM');
            } catch {
                // 进程可能已退出
            }
            if (error?.code !== 'ESRCH') {
                logger.warn(`结束子进程失败: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
}
