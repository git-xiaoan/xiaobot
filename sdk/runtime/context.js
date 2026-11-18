/**
 * 插件运行时（SDK 侧）
 *
 * 插件能用到的一切都在这里拼：规则表、存储、调度、配置、出图、跨插件服务、事件分发。
 * 框架侧只提供两样东西，其余全部由本模块实现：
 *
 * - `rpc(method, args, timeout)`  向宿主请求能力（发消息、存盘…）
 * - `post(message)`               向宿主单向下发（服务登记、服务回执）
 *
 * 日志不走这里 —— `logger` 是模块级单例，写入端由 worker 侧的管道装配。
 *
 * 这样「插件怎么写」和「内核怎么跑」彻底解耦：想改规则匹配、配置缓存、
 * 存储一致性，改 sdk 就行，框架侧那几十行管道不用动。
 *
 * @module sdk/runtime/context
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Event } from '../../src/event/event.js';
import { Bot } from '../../src/core/account/bot.js';
import { createMatcher } from '../../src/event/filter.js';
import { seg } from '../../src/shared/message/segment.js';
import { shotium } from './shotium/index.js';
import { renderFile as renderTemplateSource } from './shotium/template.js';
import { PATHS } from '../../src/shared/paths.js';
import { logger } from '../../src/shared/logger/logger.js';
import { RuleTable } from './rules.js';
import { deployDefaults, PluginConfig, validateConfigDeclarations } from './configs.js';
import { applyPlugin, declarationsOf } from './declarations.js';
import { runAppHooks } from '../plugin.js';
import { WorkerStorage } from './storage.js';
import { Timers } from './timers.js';

/** RPC 结果里的错误只需要一行摘要，不需要整段堆栈 */
function format(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.message;
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/**
 * 把入口导出规范化为 Plugin 类数组
 *
 * ```js
 * export default Echo;                    // 单个类
 * export default [Echo, Stats];           // 类数组
 * export default { plugins: [Echo] };     // 显式命名
 * ```
 * @param {any} exported
 * @returns {Function[]}
 */
export function normalizeExports(exported) {
    if (typeof exported === 'function') return [exported];
    if (Array.isArray(exported)) return exported;
    if (exported && typeof exported === 'object' && Array.isArray(exported.plugins)) {
        return exported.plugins;
    }
    return [];
}

/**
 * 合并多个 Plugin 实例的声明
 *
 * 一个包拆成多个类、或一个类携带多个功能模块，合并后形状一致：
 * `titles` 逐个列出，`provides` / `inject` 取并集。
 * @param {Array<ReturnType<typeof declarationsOf>>} list
 */
export function mergeDeclarations(list) {
    const merged = {
        title: '',
        titles: [],
        dsc: '',
        provides: [],
        inject: [],
        injectOptional: [],
    };
    for (const item of list) {
        const titles = item.titles?.length ? item.titles : item.title ? [item.title] : [];
        for (const title of titles) {
            if (!merged.titles.includes(title)) merged.titles.push(title);
        }
        if (!merged.title && titles.length) merged.title = titles[0];
        if (!merged.dsc && item.dsc) merged.dsc = item.dsc;
        for (const field of ['provides', 'inject', 'injectOptional']) {
            for (const value of item[field] ?? []) {
                if (!merged[field].includes(value)) merged[field].push(value);
            }
        }
    }
    return merged;
}

/**
 * 构造插件运行时
 *
 * @param {{
 *   rpc: (method: string, args?: Record<string, any>, timeoutMs?: number) => Promise<any>,
 *   post: (message: any) => void,
 * }} io 宿主提供的通道
 */
export function createRuntime(io) {
    const { rpc, post } = io;

    /** @type {Array<any>} 一个包里的全部 Plugin 实例（入口类 + apps/ 里的类） */
    let plugins = [];
    let pluginId = '';
    let configDir = null;
    let configs = null;
    let meta = {};
    let pluginDir = '';
    /** 事件闸门：假时事件不投递、定时器不触发 */
    let enabled = false;
    /** 语义暂停：由 `pause()` / `resume()` 维护，与闸门独立 */
    let paused = false;
    /** @type {Array<any>} 账号快照（`ctx.accounts()` 同步读它） */
    let accountsSnapshot = [];

    /** 规则表：全部规则共用一个订阅 */
    const rules = new RuleTable();
    let ruleOff = null;

    /** @type {Array<{ matcher: (e: any, m?: any) => boolean, handler: Function }>} */
    const handlers = [];
    /** @type {Array<() => void>} */
    const disposables = [];
    /** @type {Map<string, any>} 本线程对外提供的服务实现 */
    const exposed = new Map();
    /** @type {Map<string, any>} 远端服务的本地代理 */
    const serviceProxies = new Map();

    // ── 日志 ────────────────────────────────────────────────
    //
    // 插件自己写的内容原样落地；只有「框架替插件报的错」才补插件 ID。

    function reportPluginError(message) {
        logger.error(pluginId ? `${pluginId} ${message}` : String(message));
    }

    // ── 存储（SDK 附加模块，自己落盘） ────────────────

    let storage = new WorkerStorage();

    /** 插件私有数据文件：`data/<kind>/<pluginId>.json` */
    function dataFileOf(kind) {
        return pluginId ? join(PATHS.dataDir, kind, `${pluginId}.json`) : null;
    }

    // ── 定时器 ──────────────────────────────────────────────
    // 本地创建、本地触发；定义落盘，暂停与重启后可还原

    /** 按方法名找实现：模块方法已在构造期 bind，类方法这里补上 */
    function resolveTimerHandler(name) {
        for (const item of plugins) {
            const fn = item?.[name];
            if (typeof fn === 'function') return fn.bind(item);
        }
        return null;
    }

    const timers = new Timers({
        onError: (error, label) => reportPluginError(`定时器${label ? `「${label}」` : ''}回调失败: ${format(error)}`),
        shouldRun: () => enabled,
        resolve: resolveTimerHandler,
    });

    // ── 跨插件服务 ──────────────────────────────────────────

    function announceService(name, impl) {
        const methods = impl ? Object.keys(impl).filter((key) => typeof impl[key] === 'function') : [];
        post({ kind: 'service-reg', name, methods });
    }

    function provide(name, impl) {
        if (!impl || typeof impl !== 'object') throw new TypeError('ctx.provide 的服务必须是对象');
        exposed.set(name, impl);
        announceService(name, impl);

        return disposeOnce(() => {
            exposed.delete(name);
            announceService(name, null);
        });
    }

    async function service(name) {
        const cached = serviceProxies.get(name);
        if (cached) return cached;

        const info = await rpc('service.resolve', { name });
        if (!info) throw new Error(`服务不存在: ${name}`);

        const proxy = {};
        for (const method of info.methods ?? []) {
            proxy[method] = (...args) => rpc('service.call', { name, method, args });
        }
        serviceProxies.set(name, proxy);
        return proxy;
    }

    async function hasService(name) {
        return Boolean(await rpc('service.resolve', { name }));
    }

    // ── 门面对象 ────────────────────────────────────────────

    const dispatcherProxy = {
        call: (request) => rpc('action', request),
    };

    const accountsProxy = {
        get: (id) => accountsSnapshot.find((account) => account.id === id) ?? null,
    };

    function createBot(account) {
        if (!account?.id) return null;
        // 归属固定 Plugin
        return new Bot({
            accountId: account.id,
            dispatcher: dispatcherProxy,
            accounts: accountsProxy,
            origin: 'Plugin',
        });
    }

    const render = {
        html: (source, options) => shotium.renderHtml(source, options),
        file: (file, options) => shotium.renderFile(file, options),
        template(name, data, options) {
            const roots = pluginDir ? [join(pluginDir, 'resources')] : [];
            if (!roots.length) throw new Error('插件目录未知，无法定位模板（如需自定义路径请用 render.file）');
            return shotium.renderTemplate(roots, name, data, options);
        },
        async markup(name, data) {
            if (!pluginDir) throw new Error('插件目录未知，无法定位模板');
            const result = await renderTemplateSource([join(pluginDir, 'resources')], name, data);
            return result.html;
        },
    };

    function disposeOnce(fn) {
        const wrapped = () => {
            const index = disposables.indexOf(wrapped);
            if (index >= 0) disposables.splice(index, 1);
            try {
                fn();
            } catch {
                // 单个清理失败不影响其它
            }
        };
        disposables.push(wrapped);
        return wrapped;
    }

    /**
     * 订阅事件
     * @param {unknown} filter
     * @param {Function} handler
     */
    function subscribe(filter, handler) {
        if (typeof handler !== 'function') throw new TypeError('ctx.on 的 handler 必须是函数');
        const entry = { matcher: createMatcher(filter), handler };
        handlers.push(entry);
        return disposeOnce(() => {
            const index = handlers.indexOf(entry);
            if (index >= 0) handlers.splice(index, 1);
        });
    }

    function ensureRuleDispatcher() {
        if (ruleOff) return;
        // 订阅全部事件，事件类型过滤在规则表里做
        ruleOff = subscribe(null, async (session) => {
            await rules.run(session, (entry) => entry.handler(session));
        });
    }

    const ctx = {
        pluginId: '',
        logger,
        log: logger,
        meta,
        seg,

        get enabled() {
            return enabled;
        },

        /** 是否处于暂停（`onPause` 已跑、`onResume` 未跑） */
        get paused() {
            return paused;
        },

        on(filter, handler) {
            return subscribe(filter, handler);
        },

        rule(reg, handler, options = {}) {
            if (typeof handler !== 'function') throw new TypeError('ctx.rule 的 handler 必须是函数');
            const event = options.event ?? null;
            const off = rules.add({ reg, handler, event, priority: options.priority });
            ensureRuleDispatcher();
            return off;
        },

        effect(factory) {
            const cleanup = factory();
            return disposeOnce(typeof cleanup === 'function' ? cleanup : () => {});
        },

        provide,
        service,
        hasService,

        bot(accountId) {
            const account = accountId
                ? accountsSnapshot.find((item) => item.id === accountId)
                : (accountsSnapshot.find((item) => item.online) ?? accountsSnapshot[0]);
            const bot = createBot(account);
            if (!bot) throw new Error('没有可用的机器人账号');
            return bot;
        },

        accounts() {
            return accountsSnapshot;
        },

        render,

        get configDir() {
            return configDir;
        },

        get configs() {
            return configs;
        },

        get paths() {
            return PATHS;
        },
    };

    Object.defineProperty(ctx, 'storage', { get: () => storage, enumerable: true });
    Object.defineProperty(ctx, 'timers', { get: () => timers, enumerable: true });

    // ── 事件 ────────────────────────────────────────────────

    async function event(message) {
        if (!enabled) return;
        // 账号快照随事件下发：新上线的账号也能被立刻发现
        if (Array.isArray(message.accounts)) accountsSnapshot = message.accounts;

        const session = new Event({
            event: message.event,
            meta: message.meta ?? {},
            bot: createBot(message.account),
            account: message.account ?? null,
        });

        const matched = handlers.filter((entry) => entry.matcher(message.event, message.meta));
        for (const entry of matched) {
            try {
                await entry.handler(session);
            } catch (error) {
                reportPluginError(`处理事件 ${message.event?.id} 失败: ${format(error)}`);
            }
        }
    }

    /** 宿主路由来的服务调用：本地分派后回传 */
    async function serviceRequest(message) {
        const { id, name, method, args } = message;
        try {
            const impl = exposed.get(name);
            if (!impl) throw new Error(`服务未注册: ${name}`);
            const fn = impl[method];
            if (typeof fn !== 'function') throw new Error(`服务 ${name} 没有方法 ${method}`);
            const value = await fn.apply(impl, args ?? []);
            post({ kind: 'service-res', id, ok: true, value });
        } catch (error) {
            post({ kind: 'service-res', id, ok: false, error: format(error) });
        }
    }

    // ── 生命周期 ────────────────────────────────────────────

    async function load(payload) {
        const url = pathToFileURL(payload.entry).href;
        const module = await import(url);
        const exported = module.default ?? module.plugin;

        const list = normalizeExports(exported);
        if (!list.length) {
            throw new Error('插件入口必须导出 Plugin 子类（单个、数组或 { plugins: [] }）');
        }
        for (const [index, Ctor] of list.entries()) {
            if (typeof Ctor !== 'function') {
                throw new Error(`导出的第 ${index + 1} 项不是 Plugin 子类`);
            }
        }

        // 模块由插件类自己 import 后交给 super({ apps })；框架不扫描任何目录
        plugins = list.map((Ctor) => new Ctor());

        ctx.pluginId = payload.pluginId ?? '';
        pluginId = ctx.pluginId;

        return mergeDeclarations(plugins.map((item) => declarationsOf(item)));
    }

    async function setup(payload) {
        configDir = payload.configDir ?? null;
        pluginDir = payload.pluginDir ?? '';
        meta = payload.meta ?? {};
        ctx.meta = meta;
        accountsSnapshot = payload.accounts ?? [];

        // 存储与定时任务的落盘位置由 SDK 自己算，框架不下发
        storage.configure({ file: dataFileOf('storage') });
        timers.configure({ file: dataFileOf('timers') });

        // 各实例的 configs 声明并集，先校验再部署
        const declarations = plugins.map((item) => item?.spec?.configs ?? []);
        for (const [index, list] of declarations.entries()) {
            const errors = validateConfigDeclarations(list);
            if (errors.length) {
                throw new Error(`插件 ${ctx.pluginId} 的第 ${index + 1} 个类 configs 声明非法: ${errors.join('; ')}`);
            }
        }

        // 铺地：包内默认配置 → config/<id>/（已存在则跳过）
        if (configDir) {
            deployDefaults({
                pluginDir: payload.pluginDir ?? '',
                configDir,
                configs: declarations.flat(),
                logger,
            });
            configs = new PluginConfig({ dir: configDir });
        }

        // 先全部挂 ctx 并注册触发源，再统一跑模块钩子与类钩子
        for (const item of plugins) {
            item.__attach(ctx);
        }
        for (const item of plugins) {
            applyPlugin(ctx, item);
        }
        // 模块钩子由框架驱动：插件类覆盖 onLoad 时不需要 `super.onLoad()`
        for (const item of plugins) {
            await runAppHooks(item.spec.apps, 'onLoad', item);
            await item.onLoad?.();
        }

        // 插件已就绪，从磁盘读回上次的任务定义（句柄在 start 之后建）
        timers.load();
    }

    async function start(payload = {}) {
        for (const item of plugins) {
            await runAppHooks(item.spec.apps, 'onStart', item);
            await item.onStart?.();
        }
        // 蓝绿重载时宿主会要求静音启动
        enabled = payload.active !== false;
        // onStart 里声明的任务已覆盖同名定义，剩下的从持久化还原
        if (enabled) timers.resume();
    }

    async function stop() {
        enabled = false;
        // 逆序停止；模块先停，类后停
        for (const item of [...plugins].reverse()) {
            try {
                await runAppHooks(item.spec.apps, 'onStop', item, { reverse: true });
                await item.onStop?.();
            } catch (error) {
                reportPluginError(`停止插件实例失败: ${format(error)}`);
            }
        }
    }

    async function dispose() {
        enabled = false;
        timers.dispose();
        rules.clear();
        ruleOff = null;
        exposed.clear();
        serviceProxies.clear();
        const items = [...disposables].reverse();
        disposables.length = 0;
        for (const fn of items) {
            try {
                fn();
            } catch {
                // 忽略
            }
        }
        handlers.length = 0;
        plugins = [];
        // 出图用的浏览器进程：不关会拖住线程退出
        await shotium.close();
    }

    /** 串行化生命周期钩子，避免快速开关时 onPause / onResume 乱序 */
    let lifecycleChain = Promise.resolve();
    function queueLifecycle(task) {
        const next = lifecycleChain.then(task);
        // 链本身不能断：一个钩子抛错不应让后续钩子永不执行
        lifecycleChain = next.catch(() => {});
        return next;
    }

    /**
     * 事件闸门
     *
     * 只控制事件是否投递，不跑任何钩子。
     * 蓝绿重载的静音启动、停用前的 drain 都用它。
     *
     * 开闸时同步定时器：磁盘还原的任务与静态启动下未 resume 的情况，
     * 都靠这里补建句柄（`Timers.resume()` 对已存在的句柄是幂等的）。
     */
    function setEnabled(value) {
        const next = Boolean(value);
        enabled = next;
        if (next) timers.resume();
        return enabled;
    }

    /** 暂停：关闸、停定时器、让插件清理自有资源（逆序，类钩子在后） */
    function pause() {
        return queueLifecycle(async () => {
            enabled = false;
            paused = true;
            timers.pause();
            for (const item of [...plugins].reverse()) {
                try {
                    await runAppHooks(item.spec.apps, 'onPause', item, { reverse: true });
                    await item.onPause?.();
                } catch (error) {
                    reportPluginError(`暂停插件实例失败: ${format(error)}`);
                }
            }
        });
    }

    /** 恢复：插件先重建自有资源，SDK 定时器随后还原，最后开闸 */
    function resume() {
        return queueLifecycle(async () => {
            for (const item of plugins) {
                try {
                    await runAppHooks(item.spec.apps, 'onResume', item);
                    await item.onResume?.();
                } catch (error) {
                    reportPluginError(`恢复插件实例失败: ${format(error)}`);
                }
            }
            timers.resume();
            paused = false;
            enabled = true;
        });
    }

    return { ctx, load, setup, start, stop, dispose, setEnabled, pause, resume, event, serviceRequest };
}
