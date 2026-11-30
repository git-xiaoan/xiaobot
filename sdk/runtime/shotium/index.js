/**
 * shotium：HTML → 图片
 *
 * 引擎是 `@shotkit/shotium`：裁掉 V8 的 Chromium 内核，以 Node-API 跑在本进程里。
 * 不启浏览器进程、不依赖系统 Chrome；代价是模板里的 `<script>` 不执行。
 *
 * @module runtime/shotium
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ShotiumError } from './errors.js';
import { renderFile as renderTemplateFile } from './template.js';

/**
 * 引擎模块（只加载一次）
 *
 * 按需动态引入：平台二进制是可选依赖，顶层 import 缺失会连带整个 SDK 加载失败。
 */
let enginePromise = null;

function engine() {
    enginePromise ??= import('@shotkit/shotium')
        .then((mod) => mod.default ?? mod)
        .catch((error) => {
            enginePromise = null;
            throw new ShotiumError(
                `无法加载 @shotkit/shotium：${error.message}\n` +
                    '请执行 pnpm add @shotkit/shotium，并确认已装上本平台的二进制包' +
                    '（@shotkit/shotium-<平台>-<架构>）。',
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
    baseUrl: null,
};

/** 整页高度上限 */
const MAX_PAGE_HEIGHT = 20_000;

export class Shotium {
    /** @type {any | null} 已启动的引擎模块 */
    #engine = null;

    /** 引擎是否已就绪 */
    get ready() {
        return this.#engine !== null;
    }

    /**
     * 渲染 HTML
     * @param {string} html
     * @param {ShotiumOptions} [options]
     * @returns {Promise<Buffer>}
     */
    async renderHtml(html, options = {}) {
        if (typeof html !== 'string') throw new ShotiumError('renderHtml 需要 HTML 字符串');
        const settings = normalize(options);

        // 引擎不收 data:，片段也需落脚点解析相对资源，统一写临时文件
        const dir = await mkdtemp(path.join(tmpdir(), 'shotium-'));
        try {
            const file = path.join(dir, 'index.html');
            await writeFile(file, asDocument(html, settings.baseUrl), 'utf8');
            return await this.#capture(pathToFileURL(file).href, settings);
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }

    /** 渲染本地 HTML 文件（相对资源按文件目录解析） */
    async renderFile(file, options = {}) {
        return this.#capture(pathToFileURL(path.resolve(file)).href, normalize(options));
    }

    /**
     * 渲染模板（语法见 template.js）
     * @param {string[]} roots 模板根目录
     * @param {string} name 相对模板根路径，扩展名可省
     * @param {Record<string, any>} [data]
     * @param {ShotiumOptions} [options]
     */
    async renderTemplate(roots, name, data = {}, options = {}) {
        const { html, file } = await renderTemplateFile(roots, name, data);
        // 模板里的相对资源按模板所在目录解析
        return this.renderHtml(html, { baseUrl: path.dirname(file), ...options });
    }

    /** 停止引擎（插件停用时调用） */
    async close() {
        const native = this.#engine;
        if (!native) return;
        this.#engine = null;
        await native.stop();
    }

    // ── 内部 ────────────────────────────────────────────────

    /** 截一张整页图 */
    async #capture(url, settings) {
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

    /** 启动引擎（幂等）。关闭 HTTP 缓存：模板资源都在本地，开着只会留无用文件 */
    async #start() {
        if (this.#engine) return this.#engine;
        const native = await engine();
        try {
            native.start({ cacheDir: null });
        } catch (error) {
            throw new ShotiumError(`shotium 引擎启动失败：${error.message}`, { cause: error });
        }
        this.#engine = native;
        return native;
    }
}

/**
 * @typedef {Object} ShotiumOptions
 * @property {number} [width] 视口宽度（CSS 像素），默认 800
 * @property {number} [deviceScaleFactor] 像素密度，默认 2（二倍图）
 * @property {'png' | 'jpeg'} [type] 输出格式，默认 png
 * @property {number} [quality] jpeg 质量 1-100，默认 90
 * @property {number} [timeout] 页面加载超时（毫秒），默认 20000
 * @property {string | null} [baseUrl] 相对资源根目录
 */

/** 渲染参数默认值（type 文档见 types.d.ts） */
function normalize(options) {
    const settings = { ...DEFAULTS, ...options };
    settings.width = Math.max(1, Math.round(settings.width));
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

/** 补全文档骨架并注入 `<base>`（片段无 doctype 会进怪异模式） */
function asDocument(html, baseUrl) {
    const base = baseUrl ? `<base href="${dirUrl(baseUrl)}">` : '';

    if (/<html[\s>]/i.test(html)) {
        if (!base || !/<head[^>]*>/i.test(html)) return html;
        return html.replace(/<head[^>]*>/i, (match) => `${match}${base}`);
    }

    return `<!DOCTYPE html><html><head><meta charset="utf-8">${base}</head><body>${html}</body></html>`;
}

/** 目录 → 以 `/` 结尾的 file:// 地址 */
function dirUrl(dir) {
    const href = pathToFileURL(path.resolve(dir)).href;
    return href.endsWith('/') ? href : `${href}/`;
}

/** 进程内共享实例 */
export const shotium = new Shotium();

export { ShotiumError };
