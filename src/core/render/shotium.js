/**
 * shotium 引擎（主进程唯一实例）
 *
 * 引擎是 `@pixel.js/shotium`：裁掉 V8 的 Chromium 内核，以 Node-API 跑在本进程里。
 * Blink 每进程只能初始化一次且不可撤销，而 worker 线程共享同一进程，
 * 因此引擎必须由主进程唯一持有 —— 插件在 worker 里通过 RPC 借用。
 *
 * @module core/render/shotium
 */

import { ShotiumError } from '../../shared/errors.js';

/**
 * 引擎模块（只加载一次）
 *
 * 按需动态引入：平台二进制是可选依赖，顶层 import 缺失会连带整个内核启动失败。
 */
let enginePromise = null;

function engine() {
    enginePromise ??= import('@pixel.js/shotium')
        .then((mod) => mod.default ?? mod)
        .catch((error) => {
            enginePromise = null;
            throw new ShotiumError(
                `无法加载 @pixel.js/shotium：${error.message}\n` +
                    '请执行 pnpm add @pixel.js/shotium，并确认已装上本平台的二进制包' +
                    '（@pixel.js/shotium-<平台>-<架构>）。',
                { cause: error }
            );
        });
    return enginePromise;
}

/** 默认渲染参数（deviceScaleFactor 2 = 二倍图） */
const DEFAULTS = {
    width: 800,
    deviceScaleFactor: 2,
    type: 'png',
    quality: 90,
    timeout: 20_000,
};

/** 整页高度上限 */
const MAX_PAGE_HEIGHT = 20_000;

export class Shotium {
    /** @type {any | null} 已启动的引擎模块 */
    #engine = null;
    /** @type {Promise<any> | null} 启动中的引擎：并发首次调用只启动一次 */
    #starting = null;
    /** 工作集是否已回收（引擎仍在，下次出图只付页面恢复的成本） */
    #released = false;

    /** 引擎是否已就绪 */
    get ready() {
        return this.#engine !== null;
    }

    /** 内存是否已空闲回收（引擎未卸载） */
    get released() {
        return this.#released;
    }

    /**
     * 截一张整页图
     *
     * 只接受 `file://` 地址：插件侧已把 HTML 落到临时文件，
     * 引擎不收 `data:`，片段也需要落脚点解析相对资源。
     *
     * @param {string} url
     * @param {ShotiumOptions} [options]
     * @returns {Promise<Buffer>}
     */
    async capture(url, options = {}) {
        if (typeof url !== 'string' || !url.startsWith('file://')) {
            throw new ShotiumError('capture 需要 file:// 地址');
        }
        const settings = normalize(options);
        const native = await this.#start();

        const base = {
            file: url,
            type: settings.type,
            quality: settings.type === 'jpeg' ? settings.quality : undefined,
            scale: settings.deviceScaleFactor,
            // 模板可能引用同目录的 css / 图片
            allowFileAccess: true,
            pageGotoParams: { timeout: settings.timeout },
        };

        try {
            // 整页分两趟：fullPage 会把短内容补到视口高度，也会被超宽内容撑开宽度
            // （body 默认 8px margin 即多出 8px）。先以 1px 视口量真实高度，
            // 再按「该高度 + 指定宽度」普通截图。测量这趟用 png + scale 1，
            // 且不带 quality（png 拒绝）。
            const probe = await native.screenshot({
                ...base,
                type: 'png',
                quality: undefined,
                scale: 1,
                fullPage: true,
                viewport: { width: settings.width, height: 1 },
            });
            const height = Math.min(MAX_PAGE_HEIGHT, Math.max(1, pngHeightOf(probe.image)));
            const out = await native.screenshot({ ...base, viewport: { width: settings.width, height } });
            return out.image;
        } catch (error) {
            if (error instanceof ShotiumError) throw error;
            throw new ShotiumError(`渲染失败：${error.message}`, { cause: error });
        }
    }

    /**
     * 回收内存（同步）
     *
     * 引擎不卸载，只把工作集还给系统：下次出图以几毫秒的缺页换回，
     * 比 `close()` 后重新启动便宜得多，也没有跨 await 的竞态窗口。
     * @returns {boolean} 本次是否真的回收了
     */
    releaseMemory() {
        const native = this.#engine;
        if (!native || this.#released) return false;
        try {
            native.releaseMemory({ releaseWorkingSet: true });
            this.#released = true;
            return true;
        } catch {
            return false;
        }
    }

    /** 停掉引擎，把可重建的内存还给系统（下次 `capture` 自动重启） */
    async close() {
        const native = this.#engine;
        if (!native) return;
        this.#engine = null;
        this.#released = false;
        await native.stop();
    }

    /** 启动引擎（幂等）。关闭 HTTP 缓存：模板资源都在本地，开着只会留无用文件 */
    async #start() {
        if (this.#engine) {
            // 引擎已加载但可能处于回收状态：接下来的出图会把页面重新换入
            this.#released = false;
            return this.#engine;
        }
        // 首次启动可能很慢；并发请求共享同一次启动，不重复初始化原生引擎
        if (!this.#starting) {
            const starting = (async () => {
                const native = await engine();
                try {
                    native.start({ cacheDir: null });
                } catch (error) {
                    throw new ShotiumError(`shotium 引擎启动失败：${error.message}`, { cause: error });
                }
                this.#engine = native;
                this.#released = false;
                return native;
            })();
            this.#starting = starting;
            const clear = () => {
                if (this.#starting === starting) this.#starting = null;
            };
            starting.then(clear, clear);
        }
        return this.#starting;
    }
}

/**
 * @typedef {Object} ShotiumOptions
 * @property {number} [width] 视口宽度（CSS 像素），默认 800
 * @property {number} [deviceScaleFactor] 像素密度，默认 2（二倍图）
 * @property {'png' | 'jpeg'} [type] 输出格式，默认 png
 * @property {number} [quality] jpeg 质量 1-100，默认 90
 * @property {number} [timeout] 页面加载超时（毫秒），默认 20000
 */

/**
 * 归一化渲染参数
 *
 * worker 传来的值不可信：越界值会让引擎报错或渲染异常，一律夹到有效区间。
 * @param {Record<string, any>} options
 */
function normalize(options) {
    const settings = { ...DEFAULTS, ...(options ?? {}) };
    settings.width = Math.max(1, Math.round(Number(settings.width) || DEFAULTS.width));
    // 引擎 scale 有效范围 0.01-8
    settings.deviceScaleFactor = Math.min(8, Math.max(0.01, Number(settings.deviceScaleFactor) || 1));
    settings.type = settings.type === 'jpeg' || settings.type === 'jpg' ? 'jpeg' : 'png';
    settings.quality = Math.min(100, Math.max(1, Math.round(Number(settings.quality) || DEFAULTS.quality)));
    settings.timeout = Math.max(1, Math.round(Number(settings.timeout) || DEFAULTS.timeout));
    return settings;
}

/** 从 PNG 的 IHDR 读高度（IHDR 恒在偏移 12） */
function pngHeightOf(buffer) {
    const isPng = Buffer.isBuffer(buffer) && buffer.length >= 24 && buffer.readUInt32BE(12) === 0x49484452;
    if (!isPng) throw new ShotiumError('测量整页高度失败：引擎返回的不是 PNG');
    return buffer.readUInt32BE(20);
}
