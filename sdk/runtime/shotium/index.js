import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from './browser.js';
import { ShotiumError } from './errors.js';
import { renderFile as renderTemplateFile } from './template.js';

/**
 * shotium：HTML → 图片
 *
 * 框架级渲染能力，插件发图（设置面板、统计报表、帮助文档）时不必各装一套 puppeteer。
 *
 * 设计要点：
 * - **不加新依赖**：直接用 CDP 协议（复用已有的 `ws`）驱动系统浏览器。
 * - **一个浏览器进程 + 每次渲染一个标签页**：浏览器常驻，标签页用完即关。
 * - **空闲自动退出**：避免常驻浏览器白占内存。
 *
 * ```js
 * import { shotium } from './shotium/index.js';
 *
 * const png = await shotium.renderHtml('<h1>你好</h1>', { width: 800 });
 * const jpg = await shotium.renderFile('/abs/page.html', { type: 'jpeg', quality: 80 });
 * ```
 */

/** 默认渲染参数 */
const DEFAULTS = Object.freeze({
    width: 800,
    height: 600,
    deviceScaleFactor: 2,
    fullPage: true,
    type: 'png',
    quality: undefined,
    transparent: false,
    timeout: 20_000,
    waitFor: null,
    waitTimeout: 3_000,
    baseUrl: null,
});

export class Shotium {
    /** @type {ReturnType<typeof launchBrowser> extends Promise<infer T> ? T : never | null} */
    #browser = null;
    /** @type {Promise<any> | null} 正在启动的浏览器（并发渲染共用一次启动） */
    #starting = null;
    #idleTimer = null;
    #active = 0;
    /** @type {Promise<void>} 串行释放 */
    #closing = Promise.resolve();

    /**
     * @param {{ browserPath?: string, idleTimeout?: number, concurrency?: number, launchTimeout?: number }} [options]
     *   `idleTimeout` 空闲多久后关闭浏览器（毫秒，0 = 不自动关闭）
     *   `concurrency` 同时渲染的标签页上限
     */
    constructor(options = {}) {
        this.options = {
            browserPath: options.browserPath ?? null,
            idleTimeout: options.idleTimeout ?? 60_000,
            concurrency: Math.max(1, options.concurrency ?? 2),
            launchTimeout: options.launchTimeout ?? 20_000,
        };
        /** @type {Array<() => void>} 等待并发空位的队列 */
        this.#waiters = [];
    }

    /** @type {Array<() => void>} */
    #waiters;

    /** 浏览器是否已就绪 */
    get ready() {
        return Boolean(this.#browser?.connection?.connected);
    }

    /**
     * 渲染一段 HTML
     * @param {string} html
     * @param {ShotiumOptions} [options]
     * @returns {Promise<Buffer>}
     */
    async renderHtml(html, options = {}) {
        if (typeof html !== 'string') throw new ShotiumError('renderHtml 需要 HTML 字符串');
        const settings = normalizeOptions(options);

        // 相对路径资源（css / 字体）需要落脚点：没有 baseUrl 时临时文件放在系统临时目录，
        // 由调用方通过 baseUrl 指定资源根目录时再注入 <base>
        const dir = await mkdtemp(path.join(tmpdir(), 'shotium-page-'));
        const file = path.join(dir, 'index.html');
        try {
            await writeFile(file, asDocument(html, settings.baseUrl), 'utf8');
            return await this.#renderUrl(pathToFileURL(file).href, settings);
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }

    /**
     * 渲染一个本地 HTML 文件
     *
     * 相对路径的 css / 图片会按文件所在目录解析，因此模板目录可以直接放资源。
     * @param {string} file
     * @param {ShotiumOptions} [options]
     * @returns {Promise<Buffer>}
     */
    async renderFile(file, options = {}) {
        const settings = normalizeOptions(options);
        return this.#renderUrl(pathToFileURL(path.resolve(file)).href, settings);
    }

    /**
     * 渲染模板
     *
     * 模板语法见 `template.js`（art-template 子集）。
     * @param {string[]} roots 模板根目录，按顺序查找
     * @param {string} name 相对模板根的路径，扩展名可省略
     * @param {Record<string, any>} [data]
     * @param {ShotiumOptions} [options]
     * @returns {Promise<Buffer>}
     */
    async renderTemplate(roots, name, data = {}, options = {}) {
        const { html, file } = await renderTemplateFile(roots, name, data);
        const settings = normalizeOptions({ baseUrl: path.dirname(file), ...options });
        return this.renderHtml(html, settings);
    }

    /** 关闭浏览器并清理临时目录 */
    async close() {
        this.#clearIdle();
        this.#closing = this.#closing.then(async () => {
            const browser = this.#browser;
            this.#browser = null;
            this.#starting = null;
            if (browser) await browser.close().catch(() => {});
        });
        await this.#closing;
    }

    // ── 内部 ────────────────────────────────────────────────

    async #renderUrl(url, settings) {
        await this.#acquire();
        this.#clearIdle();
        this.#active += 1;
        try {
            const browser = await this.#ensureBrowser();
            return await capture(browser.connection, url, settings);
        } finally {
            this.#active -= 1;
            this.#release();
            this.#scheduleIdle();
        }
    }

    async #ensureBrowser() {
        if (this.ready) return this.#browser;
        if (this.#starting) return this.#starting;

        this.#starting = launchBrowser({
            browserPath: this.options.browserPath ?? undefined,
            timeout: this.options.launchTimeout,
        })
            .then((browser) => {
                this.#browser = browser;
                this.#starting = null;
                return browser;
            })
            .catch((error) => {
                this.#starting = null;
                throw error;
            });

        return this.#starting;
    }

    /** 并发闸门：标签页数量上限，超出排队 */
    #acquire() {
        if (this.#active < this.options.concurrency) return Promise.resolve();
        return new Promise((resolve) => this.#waiters.push(resolve));
    }

    #release() {
        const next = this.#waiters.shift();
        if (next) next();
    }

    #scheduleIdle() {
        this.#clearIdle();
        if (!this.options.idleTimeout || this.#active > 0) return;
        this.#idleTimer = setTimeout(() => {
            this.#idleTimer = null;
            if (this.#active === 0) void this.close();
        }, this.options.idleTimeout);
        this.#idleTimer.unref?.();
    }

    #clearIdle() {
        if (this.#idleTimer) {
            clearTimeout(this.#idleTimer);
            this.#idleTimer = null;
        }
    }
}

/**
 * @typedef {Object} ShotiumOptions
 * @property {number} [width] 视口宽度（CSS 像素）
 * @property {number} [height] 视口高度
 * @property {number} [deviceScaleFactor] 像素密度，2 = 二倍图
 * @property {boolean} [fullPage] 截取整页（长面板要开）
 * @property {'png' | 'jpeg'} [type]
 * @property {number} [quality] jpeg 质量 0-100
 * @property {boolean} [transparent] PNG 透明背景
 * @property {number} [timeout] 整体超时
 * @property {string | null} [waitFor] 等待该选择器出现
 * @property {number} [waitTimeout] 等待选择器的上限
 * @property {string | null} [baseUrl] 相对资源根目录
 */

function normalizeOptions(options) {
    const merged = { ...DEFAULTS, ...options };
    merged.width = Math.max(1, Math.round(merged.width));
    merged.height = Math.max(1, Math.round(merged.height));
    merged.deviceScaleFactor = Math.min(4, Math.max(0.5, Number(merged.deviceScaleFactor) || 1));
    merged.type = merged.type === 'jpeg' || merged.type === 'jpg' ? 'jpeg' : 'png';
    if (merged.type === 'jpeg') {
        merged.quality = Math.min(100, Math.max(1, Math.round(merged.quality ?? 90)));
    } else {
        merged.quality = undefined;
    }
    return merged;
}

/**
 * 补全文档骨架并注入 `<base>`
 *
 * 片段没有 doctype 时浏览器会进怪异模式：`body` 高度会被撑到视口，
 * 整页截图于是永远至少一屏。这里统一补成标准文档。
 */
function asDocument(html, baseUrl) {
    const base = baseUrl
        ? (() => {
              const href = pathToFileURL(path.resolve(baseUrl)).href;
              return `<base href="${href.endsWith('/') ? href : `${href}/`}">`;
          })()
        : '';

    if (/<html[\s>]/i.test(html)) {
        if (!base) return html;
        return /<head[^>]*>/i.test(html)
            ? html.replace(/<head[^>]*>/i, (match) => `${match}\n${base}`)
            : html.replace(/<html[^>]*>/i, (match) => `${match}\n<head>${base}</head>`);
    }

    return `<!DOCTYPE html><html><head><meta charset="utf-8">${base}</head><body>${html}</body></html>`;
}

/**
 * 在独立标签页里截一张图
 *
 * 每个渲染都新建标签页并自行关闭：浏览器崩溃、页面脚本死循环都只影响这一张图。
 */
async function capture(connection, url, settings) {
    const deadline = Date.now() + settings.timeout;
    const remaining = () => Math.max(1000, deadline - Date.now());

    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' }, { timeout: remaining() });
    let sessionId = null;

    try {
        const attached = await connection.send(
            'Target.attachToTarget',
            { targetId, flatten: true },
            { timeout: remaining() }
        );
        sessionId = attached.sessionId;
        const page = (method, params = {}, timeout = remaining()) =>
            connection.send(method, params, { sessionId, timeout });

        await page('Page.enable');
        await page('Runtime.enable');

        await page('Emulation.setDeviceMetricsOverride', {
            width: settings.width,
            height: settings.height,
            deviceScaleFactor: settings.deviceScaleFactor,
            mobile: false,
        });

        if (settings.transparent && settings.type === 'png') {
            await page('Emulation.setDefaultBackgroundColorOverride', {
                color: { r: 0, g: 0, b: 0, a: 0 },
            });
        }

        const loaded = connection.waitEvent('Page.loadEventFired', { sessionId, timeout: remaining() });
        await page('Page.navigate', { url });
        await loaded.promise;

        // 等字体与图片：不等的话中文字体会回退、图片位置会留白
        await page('Runtime.evaluate', {
            expression: 'document.fonts ? document.fonts.ready.then(() => true) : true',
            awaitPromise: true,
        });
        await page('Runtime.evaluate', {
            expression: `(async () => {
                const images = [...document.images].filter((img) => !img.complete);
                await Promise.all(images.map((img) => new Promise((resolve) => {
                    img.addEventListener('load', resolve, { once: true });
                    img.addEventListener('error', resolve, { once: true });
                })));
                return true;
            })()`,
            awaitPromise: true,
        });

        if (settings.waitFor) {
            await waitForSelector(page, settings.waitFor, Math.min(settings.waitTimeout, remaining()));
        }

        // 让浏览器完成一次排版，避免刚插入的内容没进截图
        await page('Runtime.evaluate', {
            expression: 'new Promise((r) => requestAnimationFrame(() => r(true)))',
            awaitPromise: true,
        });

        if (settings.fullPage) {
            // 两趟：先量内容高度，再把视口调到正好容纳它。
            // 不这么做的话整页截图会被撑到「至少一屏」，长面板下方会多出一块背景色
            const size = await contentBox(page);
            const height = Math.min(MAX_PAGE_HEIGHT, Math.max(1, Math.ceil(size.height)));
            await page('Emulation.setDeviceMetricsOverride', {
                width: settings.width,
                height,
                deviceScaleFactor: settings.deviceScaleFactor,
                mobile: false,
            });
            await page('Runtime.evaluate', {
                expression: 'new Promise((r) => requestAnimationFrame(() => r(true)))',
                awaitPromise: true,
            });
        }

        const params = { format: settings.type };
        if (settings.type === 'jpeg') params.quality = settings.quality;

        const { data } = await page('Page.captureScreenshot', params);
        if (!data) throw new ShotiumError('截图返回空数据');
        return Buffer.from(data, 'base64');
    } finally {
        if (sessionId) {
            // 标签页关闭失败不该盖掉真正的错误
            await connection.send('Target.closeTarget', { targetId }, { sessionId, timeout: 3000 }).catch(() => {});
        }
    }
}

/** 整页截图的高度上限：防止模板里的死循环撑出几万像素的图 */
const MAX_PAGE_HEIGHT = 20_000;

/**
 * 内容尺寸（CSS 像素）
 *
 * 高度取**内容本身**而不是视口：`scrollHeight` 在小页面时等于视口高度，
 * 用它当整页高度会让短内容的图下半截全是背景色。
 * 有真实滚动时（内容超过一屏）才用 `scrollHeight`。
 */
async function contentBox(page) {
    const { result } = await page('Runtime.evaluate', {
        expression: `(() => {
            const doc = document.documentElement;
            const body = document.body;
            if (!body) return { width: doc.scrollWidth, height: doc.scrollHeight };
            const style = getComputedStyle(body);
            const rect = body.getBoundingClientRect();
            const margins = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
            const content = Math.ceil(rect.height + margins);
            const scrollable = doc.scrollHeight > doc.clientHeight ? doc.scrollHeight : 0;
            return {
                width: Math.max(doc.scrollWidth, Math.ceil(rect.width)),
                height: Math.max(content, scrollable),
            };
        })()`,
        returnByValue: true,
    });
    const size = result?.value ?? {};
    return {
        width: Math.max(1, Math.ceil(size.width ?? 1)),
        height: Math.max(1, Math.ceil(size.height ?? 1)),
    };
}

/** 轮询等待选择器出现 */
async function waitForSelector(page, selector, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const { result } = await page(
            'Runtime.evaluate',
            { expression: `!!document.querySelector(${JSON.stringify(selector)})`, returnByValue: true },
            Math.max(1000, deadline - Date.now())
        );
        if (result?.value === true) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // 超时不抛错：图仍然可用，只是没等到目标元素 —— 让调用方自己决定要不要紧
}

/** 进程内共享实例 */
export const shotium = new Shotium();

export { ShotiumError };
