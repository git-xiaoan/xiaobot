/**
 * shotium 客户端（插件侧）
 *
 * 引擎由框架主进程唯一持有（每进程只能有一个 Blink），这里只做两件事：
 * 把 HTML 落到临时文件、编译模板，然后把 `file://` 地址交给内核截图。
 *
 * 模板编译是纯 JS，留在本线程；只有真正截图跨线程。
 *
 * @module runtime/shotium
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ShotiumError } from '../../../src/shared/errors.js';
import { messageOf } from '../../../src/shared/util.js';
import { renderFile as renderTemplateFile } from './template.js';

/**
 * 创建渲染器
 *
 * @param {(url: string, settings: Record<string, any>) => Promise<Buffer>} capture
 *   交出 `file://` 地址换回图片的通道（由运行时接到宿主 RPC）
 * @returns {{ renderHtml: Function, renderFile: Function, renderTemplate: Function }}
 */
export function createRenderer(capture) {
    if (typeof capture !== 'function') throw new TypeError('createRenderer 需要 capture 通道');

    /** 跨线程失败一律补回 `ShotiumError`，插件侧的 instanceof 判断才有意义 */
    async function shoot(url, settings) {
        try {
            return await capture(url, settings ?? {});
        } catch (error) {
            throw error instanceof ShotiumError ? error : new ShotiumError(messageOf(error), { cause: error });
        }
    }

    /** 渲染 HTML 字符串 */
    async function renderHtml(html, options = {}) {
        if (typeof html !== 'string') throw new ShotiumError('renderHtml 需要 HTML 字符串');
        // baseUrl 在本地消耗（写进 <base>），跨线程只传引擎参数
        const { baseUrl = null, ...settings } = options ?? {};

        // 引擎不收 data:，片段也需落脚点解析相对资源，统一写临时文件
        const dir = await mkdtemp(path.join(tmpdir(), 'shotium-'));
        try {
            const file = path.join(dir, 'index.html');
            await writeFile(file, asDocument(html, baseUrl), 'utf8');
            return await shoot(pathToFileURL(file).href, settings);
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }

    return {
        renderHtml,

        /** 渲染本地 HTML 文件（相对资源按文件目录解析） */
        async renderFile(file, options = {}) {
            const { baseUrl: _ignored, ...settings } = options ?? {};
            return shoot(pathToFileURL(path.resolve(file)).href, settings);
        },

        /**
         * 渲染模板（语法见 template.js）
         * @param {string[]} roots 模板根目录
         * @param {string} name 相对模板根路径，扩展名可省
         * @param {Record<string, any>} [data]
         * @param {Record<string, any>} [options]
         */
        async renderTemplate(roots, name, data = {}, options = {}) {
            const { html, file } = await renderTemplateFile(roots, name, data);
            // 模板里的相对资源按模板所在目录解析
            return renderHtml(html, { baseUrl: path.dirname(file), ...options });
        },
    };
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
