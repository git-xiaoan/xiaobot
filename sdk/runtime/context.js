/**
 * 插件运行时（SDK 侧）
 *
 * 插件能用的一切都在这里拼：规则表、存储、调度、配置、出图（RPC）、跨插件服务、触发派发。
 * 框架侧只提供 `rpc()`（请求能力）与 `post()`（单向下发），日志走模块级单例。
 * 这样「插件怎么写」与「内核怎么跑」彻底解耦。
 *
 * @module sdk/runtime/context
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Event } from '../../src/event/event.js';
import { Session } from '../../src/event/session.js';
import { Bot } from '../../src/core/account/bot.js';
import { seg } from '../../src/shared/message/segment.js';
import { createRenderer } from './shotium/index.js';
import { renderFile as renderTemplateSource } from './shotium/template.js';
import { PATHS } from '../../src/shared/paths.js';
import { logger } from '../../src/shared/logger/logger.js';
import { ShotiumError } from '../../src/shared/errors.js';
import { RuleTable } from './rules.js';
import { deployDefaults, PluginConfig, validateConfigDeclarations } from './config/index.js';
import { applyPlugin, declarationsOf } from './declarations.js';
import { runAppHooks } from '../plugin.js';
import { PluginStorage } from './storage/index.js';
import { Timers } from './timers/index.js';
import { ChildProcesses } from './child-processes.js';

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
 * 当前线程的插件上下文
 *
 * worker 线程与运行时一一对应，所以这是一个线程级单例。
 * `pluginContext()` 的取值来自这里，供拿不到 `this.ctx` 的代码
 * （apps 模块顶层、被 import 的普通模块）使用。
 *
 * @type {any | null}
 */
let activeContext = null;

/**
 * 取当前线程的插件上下文
 *
 * 与 `this.ctx` 是同一个对象。设计给「不在插件实例上」的代码：
 * `apps/` 模块里导出的普通函数、`src/` 下被 import 的工具函数 ——
 * 它们没有 `this`，也收不到事件对象。
 *
 * 调用时机：上下文在运行时构造时就已挂上，各字段逐步就绪 ——
 * 身份、路径、`storage`、`timers`、`meta`、账号快照在 `import()` 插件入口之前就
 * 配好（模块顶层可用）；`configs` 需要插件类的声明，`onLoad` 起可用。
 *
 * @returns {any}
 */
export function pluginContext() {
    if (!activeContext) {
        throw new Error('插件上下文尚未就绪：只能在 import 插件之后调用 pluginContext()');
    }
    return activeContext;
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
    /** 插件临时目录 `temp/<插件ID>/`（宿主下发，随插件创建） */
    let tempDir = null;
    /** 事件闸门：假时事件不投递、定时器不触发 */
    let enabled = false;
    /** @type {Array<any>} 账号快照（`ctx.accounts()` 同步读它） */
    let accountsSnapshot = [];

    /** 规则表：装配期一次性登记，运行期不可增删 */
    const rules = new RuleTable();

    /** @type {Array<() => void>} */
    const disposables = [];
    /** 插件自己拉起的外部进程：停用/卸载时统一结束，避免留下孤儿进程 */
    const children = new ChildProcesses();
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

    let storage = new PluginStorage();

    // ── 定时器 ──────────────────────────────────────────────
    // 本地创建、本地触发；定义落盘，暂停与重启后可还原

    /**
     * 按方法名找定时任务实现
     *
     * **只在插件入口类（第一个导出的类）上找**：多个类同名时不会静默选中某一个，
     * 需要跨类调用时在入口类上包一层转发方法。
     *
     * 模块方法在构造期已挂到实例上，因此入口类自己的 `apps` 方法照常可用。
     *
     * @param {string} name
     * @returns {Function | null}
     */
    function resolveTimerHandler(name) {
        const main = plugins[0];
        const fn = main?.[name];
        return typeof fn === 'function' ? fn.bind(main) : null;
    }

    const timers = new Timers({
        onError: (error, label) => reportPluginError(`定时器${label ? `「${label}」` : ''}回调失败: ${format(error)}`),
        shouldRun: () => enabled,
        resolve: resolveTimerHandler,
        // 实例还没建（模块顶层登记定时任务）时找不到回调是正常的，等 load() 再解析
        ready: () => plugins.length > 0,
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

    /**
     * 按会话平台找发送账号
     *
     * 必须指定账号：没给就是「不知道用哪个号」，返回 null 让会话不可用，
     * 绝不按平台随便挑一个。指定时还要在线且平台匹配。
     */
    function resolveAccountOf(platform, accountId) {
        if (!accountId) return null;
        const found = accountsSnapshot.find((item) => item.id === accountId);
        if (!found || !found.online || found.self?.platform !== platform) return null;
        return found;
    }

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

    /**
     * 渲染 RPC 超时
     *
     * 引擎只有一个，多插件同时出图会排队；超时必须比页面加载宽松，
     * 否则排队与慢页面会被误判成失败。上限防止异常参数长期占用 pending。
     */
    function renderTimeoutOf(settings) {
        const page = Number(settings?.timeout) > 0 ? Number(settings.timeout) : 20_000;
        return Math.min(120_000, page * 2 + 15_000);
    }

    /** 宿主转移过来的是 Uint8Array，包成 Buffer 不拷贝 */
    function toBuffer(value) {
        // 回执缺 value 不是「空图片」，是协议出错，早报早查
        if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (Buffer.isBuffer(value)) return value;
        throw new ShotiumError(`渲染回执不是图片数据: ${typeof value}`);
    }

    // 引擎在主进程，这里只有通道：交出 file:// 地址换回图片
    const renderer = createRenderer((url, settings) =>
        rpc('render', { url, settings }, renderTimeoutOf(settings)).then(toBuffer)
    );

    const render = {
        html: (source, options) => renderer.renderHtml(source, options),
        file: (file, options) => renderer.renderFile(file, options),
        template(name, data, options) {
            const roots = pluginDir ? [join(pluginDir, 'resources')] : [];
            if (!roots.length) throw new Error('插件目录未知，无法定位模板（如需自定义路径请用 render.file）');
            return renderer.renderTemplate(roots, name, data, options);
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

    const ctx = {
        pluginId: '',
        logger,
        log: logger,
        seg,

        get meta() {
            return meta;
        },

        get enabled() {
            return enabled;
        },

        effect(factory) {
            const cleanup = factory();
            return disposeOnce(typeof cleanup === 'function' ? cleanup : () => {});
        },

        /**
         * 启动外部进程，插件停用/卸载时框架自动结束
         *
         * 返回值与 `node:child_process.spawn` 一致，额外提供 `done` Promise
         * （收集 stdout/stderr 与退出码）。插件想提前结束进程可直接 `kill()`。
         */
        spawn(command, args, options) {
            return children.spawn(command, args, options);
        },

        provide,
        service,
        hasService,

        bot(accountId) {
            // 不传 accountId 时只取在线账号；全部离线就抛错，与 `session()` 口径一致
            // （不拿离线账号去发消息，再报一个难懂的错）
            const account = accountId
                ? accountsSnapshot.find((item) => item.id === accountId)
                : accountsSnapshot.find((item) => item.online);
            const bot = createBot(account);
            if (!bot) throw new Error(accountId ? `账号 ${accountId} 不存在` : '没有在线的机器人账号');
            return bot;
        },

        /**
         * 取会话（非事件路径用：定时提醒、主动发言）
         *
         * **必须给出账号**：没指定时视为不可用（`session.available === false`），
         * 不会按平台挑一个。账号离线或平台不符同样不可用，调用方自行跳过。
         *
         * @param {string} key `group-qq-123` / `channel-qq-g_c` / `private-qq-456`
         * @param {{ accountId?: string }} [options] 发送所用的账号
         * @returns {Session}
         */
        session(key, options = {}) {
            const descriptor = Session.parse(key);
            if (!descriptor) throw new TypeError(`无效的会话标识: ${String(key)}`);
            const account = resolveAccountOf(descriptor.platform, options.accountId);
            return new Session(descriptor, {
                bot: account ? createBot(account) : null,
                accountId: account?.id ?? null,
            });
        },

        accounts() {
            return accountsSnapshot;
        },

        render,

        get configDir() {
            return configDir;
        },

        /**
         * 插件包根目录（含 `package.json` / `config/` / `resources/`）
         *
         * 在 `import()` 之前就已知，模块顶层也能用。
         */
        get pluginDir() {
            return pluginDir;
        },

        /**
         * 插件临时目录 `temp/<插件ID>/`
         *
         * 随插件创建、可随时删除；用于下载缓存、中间产物等不该进 `data/` 的东西。
         * 取子目录用 `storage.dirOf()` 管的是 `data/`，两者互不干扰。
         */
        get tempDir() {
            return tempDir;
        },

        /**
         * 插件数据目录 `data/<插件ID>/`
         *
         * 与 `ctx.storage.path` 是同一个目录，框架已创建。
         * 需要写非 JSON 的数据（二进制、引擎、日志）时用它拼路径。
         */
        get dataDir() {
            return storage.path;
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

    // 线程级单例：`pluginContext()` 从这里取，供拿不到 `this.ctx` 的代码使用。
    // 此时上下文已构造完成（getter 都是惰性取值）。身份、路径、`storage`、`timers`、
    // `meta`、账号快照在 `load()` 的 `import()` 之前就配好，插件模块顶层可用；
    // `configs` 需要插件类的声明，`load()` 末尾到 `onLoad` 之间就绪。
    activeContext = ctx;

    // ── 事件 ────────────────────────────────────────────────

    /**
     * 宿主命中规则后派发回来执行
     *
     * 匹配已在框架侧完成，这里只负责重建会话并调用对应规则的 handler。
     * 返回值原样回传给宿主：`true` 表示允许继续传给下一个插件，其余都算不传递。
     * @param {{ index: number, event: any, meta?: any, account?: any,
     *   match?: any[] | null, groups?: any, accounts?: any[] }} message
     * @returns {Promise<boolean>}
     */
    async function fireTrigger(message) {
        if (!enabled) return false;
        if (Array.isArray(message.accounts)) accountsSnapshot = message.accounts;

        const entry = rules.byIndex(message.index);
        if (!entry) return false;

        const event = new Event({
            event: message.event,
            meta: message.meta ?? {},
            bot: createBot(message.account),
            account: message.account ?? null,
        });
        // 命中信息由框架带回，处理器里直接用 e.match / e.args
        if (Array.isArray(message.match)) {
            const match = [...message.match];
            if (message.groups) match.groups = message.groups;
            event.match = match;
            event.args = message.groups ?? {};
            event.matched = message.match[0] ?? '';
        }

        try {
            return (await entry.handler(event)) === true;
        } catch (error) {
            reportPluginError(`处理事件 ${message.event?.id} 失败: ${format(error)}`);
            return false;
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

    /**
     * 定下插件身份与全部宿主已知资源
     *
     * **必须在 `import()` 之前调用**：插件模块顶层就可能直接用这些值
     * （`src/storage/*.js` 在顶层取 `pluginContext().storage`、路径模块在顶层拼
     * `dataDir` / `tempDir`）。框架的职责就是先把东西备好再交给插件，
     * 不应该反过来要求插件在 `onLoad` 里"再初始化一遍"。
     *
     * `load` 与 `setup` 都会调它，重复调用幂等：同一份 payload 下结果一致，
     * `configure()` 清空句柄缓存后重建的仍是同一批路径，不会丢数据。
     *
     * @param {{
     *   pluginId?: string,
     *   dataDir?: string | null,
     *   configDir?: string | null,
     *   tempDir?: string | null,
     *   pluginDir?: string,
     *   meta?: any,
     *   accounts?: any[],
     * }} payload
     */
    function prepare(payload) {
        pluginId = payload.pluginId ?? pluginId;
        ctx.pluginId = pluginId;

        // 数据目录：显式给的优先（测试注入隔离目录）；未给且已有则沿用；
        // 都没有才按插件 ID 算；显式 `null` 表示不要数据目录（退化为纯内存）。
        // 必须粘滞：`setup` 往往不带 dataDir，若在这里重算就会把注入的目录盖掉。
        const dataDir =
            payload.dataDir !== undefined
                ? payload.dataDir
                : (storage.path ?? (pluginId ? join(PATHS.dataDir, pluginId) : null));
        storage.configure({ dir: dataDir });

        // 定时定义就是数据目录里的 timers.json：交给 TimerStore 自己读写（结构与
        // StorageFile 的「整份覆盖」不同），这里只把路径告诉它。
        // 不走 `storage.file('timers')`：那等于在存储里登记一个不属于插件的句柄，
        // 还会让 `storage.file('timers')` 看起来是可用的写法，而文档明确说不要用
        timers.configure({ file: dataDir ? join(dataDir, 'timers.json') : null });

        if (payload.configDir !== undefined) configDir = payload.configDir;
        if (payload.pluginDir !== undefined) pluginDir = payload.pluginDir;
        if (payload.tempDir !== undefined) {
            tempDir = payload.tempDir;
        } else if (!tempDir && pluginId) {
            tempDir = join(PATHS.tempDir, pluginId);
        }
        if (payload.meta !== undefined) meta = payload.meta ?? {};
        if (payload.accounts !== undefined) accountsSnapshot = payload.accounts ?? [];
    }

    /**
     * 构造配置（需要各实例的 `configs` 声明，所以只能在 `import()` 之后、实例建好）
     *
     * 幂等：重复调用只重新铺一次默认（已存在则跳过）。
     */
    function prepareConfigs() {
        // 各实例的 configs 声明并集，先校验再部署
        const declarations = plugins.map((item) => item?.spec?.configs ?? []);
        for (const [index, list] of declarations.entries()) {
            const errors = validateConfigDeclarations(list);
            if (errors.length) {
                throw new Error(`插件 ${pluginId} 的第 ${index + 1} 个类 configs 声明非法: ${errors.join('; ')}`);
            }
        }
        if (!configDir) return;

        // 铺地：包内默认配置 → config/<id>/（已存在则跳过）
        const deployed = deployDefaults({ pluginDir, configDir, configs: declarations.flat(), logger });
        // 默认文件路径以绝对路径交给 PluginConfig，读取时按层合并
        configs = new PluginConfig({ dir: configDir, defaults: Object.fromEntries(deployed.sources) });
    }

    async function load(payload) {
        // 先把宿主已知的一切备好，再 import：插件模块顶层就能直接用
        prepare(payload);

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

        // 实例建好 → 声明可用 → 配置与规则一次性构造完，后面只剩跑钩子
        prepareConfigs();
        // 规则只能在装配期注册，插件没有增删接口
        for (const item of plugins) {
            applyPlugin(rules, item);
        }

        return mergeDeclarations(plugins.map((item) => declarationsOf(item)));
    }

    async function setup(payload) {
        // 正常流程已跑过 load，这里再确认一次（幂等）；只调 setup 的场景
        // （测试与手工装配）也能拿到完整路径。
        prepare(payload);
        // 没跑过 load 时 plugins 为空，这里相当于空转；跑过则配置已建好，幂等重铺
        prepareConfigs();

        // 全部挂上 ctx，再统一跑模块钩子与类钩子
        for (const item of plugins) {
            item.__attach(ctx);
        }
        // 模块钩子由框架驱动：插件类覆盖 onLoad 时不需要 `super.onLoad()`
        for (const item of plugins) {
            await runAppHooks(item.spec.apps, 'onLoad', item);
            await item.onLoad?.();
        }

        // 插件已就绪，从磁盘读回上次的任务定义（句柄在 start 之后建）
        timers.load();

        // 把触发描述交给宿主：匹配与仲裁全在内核侧
        return { triggers: rules.describe() };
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
        // 插件自己的 onStop 可能只停了逻辑，外部进程统一在这里收尾
        await children.killAll();
    }

    async function dispose() {
        enabled = false;
        timers.dispose();
        rules.clear();
        exposed.clear();
        serviceProxies.clear();
        await children.killAll();
        const items = [...disposables].reverse();
        disposables.length = 0;
        for (const fn of items) {
            try {
                fn();
            } catch {
                // 忽略
            }
        }
        plugins = [];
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
            enabled = true;
        });
    }

    return { ctx, load, setup, start, stop, dispose, setEnabled, pause, resume, fireTrigger, serviceRequest };
}
