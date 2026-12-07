/**
 * 渲染服务
 *
 * 全进程唯一一个 shotium 引擎：Blink 每进程只能初始化一次，且 worker 线程
 * 共享同一进程 —— 引擎放主进程，"插件重载" 才不会把渲染能力一起弄丢。
 *
 * 插件通过 `rpc('render')` 借用；空闲一段时间后回收工作集（引擎不卸载），
 * 下次出图只付页面恢复的成本。只有 `close()` 才真正停机。
 *
 * @module core/render
 */

import { Shotium } from './shotium.js';
import { logger } from '../../shared/logger/logger.js';
import { messageOf } from '../../shared/util.js';
import { ShotiumError } from '../../shared/errors.js';

/** 空闲多久后回收引擎工作集 */
const IDLE_RELEASE_MS = 60_000;

export class RenderService {
    /** @type {Shotium} */
    #shotium = new Shotium();
    /** @type {NodeJS.Timeout | null} */
    #idleTimer = null;
    #closed = false;
    /** 在途渲染数：空闲回收不能打断它们 */
    #inflight = 0;

    /** 引擎是否在运行（空闲回收后仍为 true，只有 `close()` 后为 false） */
    get ready() {
        return this.#shotium.ready;
    }

    /** 空闲期间内存是否已回收（引擎未卸载） */
    get released() {
        return this.#shotium.released;
    }

    /**
     * 截一张整页图
     * @param {string} url `file://` 地址
     * @param {Record<string, any>} [settings] 渲染参数（服务侧会再校验一次）
     * @param {string} [owner] 发起方插件 ID，只用于日志归属
     * @returns {Promise<Buffer>}
     */
    async capture(url, settings = {}, owner = '') {
        // 关闭是终态：重新拉起引擎后没人会再释放它
        if (this.#closed) throw new ShotiumError('渲染服务已关闭');

        this.#inflight += 1;
        try {
            const image = await this.#shotium.capture(url, settings);
            return image;
        } catch (error) {
            logger.warn(`${owner ? `${owner} ` : ''}渲染失败: ${messageOf(error)}`);
            throw error;
        } finally {
            this.#inflight -= 1;
            // 失败时引擎可能已启动，同样要安排空闲回收
            this.#scheduleRelease();
        }
    }

    /** 停掉引擎并停止空闲计时（可重复调用；只在服务关闭时用） */
    async close() {
        this.#closed = true;
        this.#clearIdle();
        await this.#shotium.close();
    }

    /** 每次渲染后重置空闲计时 */
    #scheduleRelease() {
        if (this.#closed) return;
        this.#clearIdle();
        this.#idleTimer = setTimeout(() => {
            this.#idleTimer = null;
            this.#release();
        }, IDLE_RELEASE_MS);
        // 不因为等待释放而拖住进程退出
        this.#idleTimer.unref?.();
    }

    #clearIdle() {
        if (!this.#idleTimer) return;
        clearTimeout(this.#idleTimer);
        this.#idleTimer = null;
    }

    #release() {
        // 正在出图：不碰内存，重新排期
        if (this.#inflight > 0) {
            this.#scheduleRelease();
            return;
        }
        // 同步回收：引擎不卸载，下次出图只付页面恢复的成本，也没有竞态窗口
        if (this.#shotium.releaseMemory()) {
            logger.debug('渲染引擎空闲回收内存');
        }
    }
}
