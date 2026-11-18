/**
 * 插件基类
 *
 * 一个插件包由**一个类 + 若干功能模块**组成：
 *
 * - 类持有生命周期与业务逻辑，所有声明写在 `super()` 里
 * - 模块是纯对象（`export default { … }`），由插件类 **自己 import** 后放进 `super({ apps })`
 *
 * 框架不做任何目录扫描：模块在哪、怎么分层，完全由插件作者决定，
 * 只要最终以对象形式出现在 `apps` 数组里。数组顺序即装配顺序。
 *
 * ```js
 * import { Plugin } from 'xiaobot/sdk';
 * import chat from './apps/chat.js';
 *
 * export default class Aichat extends Plugin {
 *     constructor() {
 *         super({ title: 'AI 聊天', apps: [chat] });
 *     }
 *
 *     async onLoad() {
 *         // 不需要 super.onLoad()：模块钩子由框架驱动
 *     }
 * }
 * ```
 *
 * 处理器收到事件对象 `e`（`Event`）作为**唯一参数**。返回 `true` 表示消息
 * 已被处理，同插件后续规则不再执行。
 *
 * 生命周期三个钩子都可以不写：规则、事件订阅、`this.effect()`、`this.timers`
 * 登记的资源都由框架回收，只有自己开的 socket / 子进程这类堆资源才需要 `onStop`。
 */

import { logger } from '../src/shared/logger/logger.js';

/**
 * 模块里的元数据字段
 *
 * 其余字段一律被当作业务方法（必须是函数）。用白名单而不是黑名单：
 * 拼错的 `handler:` / `rule:` 会立刻报错。
 */
const MODULE_META = new Set([
    'title',
    'dsc',
    'event',
    'priority',
    'rules',
    'provides',
    'inject',
    'injectOptional',
    'configs',
    'onLoad',
    'onStart',
    'onPause',
    'onResume',
    'onStop',
]);

export class Plugin {
    /**
     * @param {{
     *   title?: string,
     *   dsc?: string,
     *   event?: string | string[],
     *   priority?: number,
     *   apps?: Array<PluginApp>,
     *   rule?: Array<{ reg: string | RegExp, fnc: string | Function, event?: string, priority?: number }>,
     *   task?: Array<{ cron: string, fnc: string | Function, name?: string }>,
     *   interval?: Array<{ ms: number, fnc: string | Function, name?: string }>,
     *   provides?: string[],
     *   inject?: string[],
     *   injectOptional?: string[],
     *   configs?: Array<{ source: string, target: string }>,
     * }} [spec]
     */
    constructor(spec = {}) {
        const apps = Array.isArray(spec.apps) ? spec.apps.filter(Boolean) : [];
        // 模块在构造期就已在手：一次展开、当场校验
        this.spec = buildSpec(spec, apps);
        this.#bindModuleHandlers(apps);
        this.#validateRules();
    }

    /** 已挂到实例上的模块方法名 */
    #bound = new Set();

    /** 由模块贡献的方法名（调试与断言用） */
    get boundHandlers() {
        return [...this.#bound];
    }

    /**
     * 把模块的业务方法挂到实例上
     *
     * 扁平方法与类方法等价，同一个 `fnc` 名在两边都能命中。重名一律拒绝。
     * @param {PluginApp[]} apps
     */
    #bindModuleHandlers(apps) {
        /** @type {Set<string>} */
        const taken = new Set();
        for (const app of apps) {
            const label = app.title ?? '未命名';
            for (const [name, value] of Object.entries(app)) {
                if (MODULE_META.has(name)) continue;
                if (typeof value !== 'function') {
                    throw new TypeError(
                        `模块「${label}」的字段 ${name} 既不是元数据也不是方法（当前是 ${typeof value}）`
                    );
                }
                // 与类方法 / 基类成员 / 其它模块方法重名则拒绝
                if (taken.has(name) || name in this || name in Plugin.prototype) {
                    throw new TypeError(`处理函数重名: ${name}（模块「${label}」）`);
                }
                taken.add(name);
                this[name] = value.bind(this);
                this.#bound.add(name);
            }
        }
    }

    /** 装配完成后，规则必须都能解析到实现（类方法或模块方法） */
    #validateRules() {
        for (const [index, rule] of this.spec.rule.entries()) {
            const fnc = rule?.fnc;
            if (typeof fnc === 'string' && typeof this[fnc] !== 'function') {
                throw new TypeError(`rule[${index}] 的 fnc 指向不存在的处理函数: ${fnc}`);
            }
        }
    }

    /** 框架注入的上下文（`onLoad` 起可用；构造期是 null） */
    ctx = null;

    /**
     * 子类标识
     *
     * 插件名（ID）由 `package.json` 的 `name` 决定；一个插件包可以导出多个
     * `Plugin` 子类，各自用 `title` 标识自己。
     */
    get title() {
        return this.spec.title;
    }

    /** 插件描述 */
    get dsc() {
        return this.spec.dsc;
    }

    /** 插件数据目录（`config/<id>/`），首次启动自动创建 */
    get configDir() {
        return this.ctx?.configDir ?? null;
    }

    /**
     * 插件配置读写：`this.configs.get('api', 'url.type')`
     *
     * 一个文件一份配置；默认值由 `super({ configs })` 声明，
     * 框架在首次启动时拷贝到 `config/<id>/`，之后不覆盖。
     */
    get configs() {
        return this.ctx?.configs ?? null;
    }

    /**
     * 全局路径（只读）
     *
     * 需要落盘时用它派生路径，不要用 `process.cwd()`。
     *
     * ```js
     * const file = path.join(this.paths.tempDir, 'cache.json');
     * ```
     */
    get paths() {
        return this.ctx?.paths ?? null;
    }

    /**
     * 定时器
     *
     * 在插件自己的线程里创建，回调也在本线程执行，`this` 就是插件实例。
     * 任务定义会落盘，暂停、停用与进程重启后都能还原。
     *
     * ```js
     * async onStart() {
     *     this.timers.interval(60_000, 'housekeep', '每分钟清理');
     *     this.timers.cron('0 0 8 * * *', 'morning', '早安播报');
     *     this.timers.timeout(5_000, 'audit', '启动校验');
     * }
     * ```
     *
     * 第二参传**方法名**才能持久化（函数无法序列化）；传函数只活在内存里，会告警。
     * 停用插件时框架自动取消全部任务；需要提前取消时用返回的 `{ cancel() }`。
     */
    get timers() {
        return this.ctx?.timers ?? null;
    }

    /** 日志器（与 `import { logger } from 'xiaobot/sdk'` 是同一个实例） */
    get logger() {
        return logger;
    }

    /** 日志器别名 */
    get log() {
        return logger;
    }

    /**
     * 图片渲染
     *
     * 模板在插件包内的 `resources/` 下，`name` 可省略 `.html`：
     *
     * ```js
     * const png = await this.render.template('html/help', { title: '帮助' });
     * await e.reply(this.seg.image(`base64://${png.toString('base64')}`));
     * ```
     *
     * 也可以直接渲染 HTML（`render.html`）或本地文件（`render.file`）。
     */ get render() {
        return this.ctx?.render ?? null;
    }

    /**
     * 消息段构造器（`seg.text` / `seg.image` / `seg.mention` …）
     *
     * 与 `import { seg } from 'xiaobot/sdk'` 等价。
     */
    get seg() {
        return this.ctx?.seg ?? null;
    }

    /**
     * 机器人动作门面
     *
     * 定时器回调、主动发送这类没有事件对象的场合用它：`this.bot().sendGroup(groupId, msg)`。
     * 多账号时传 `accountId`；不传取第一个在线账号。
     */
    bot(accountId) {
        return this.ctx?.bot?.(accountId) ?? null;
    }

    /**
     * 账号快照（同步、只读）
     *
     * 每项含 `id` / `self` / `online` / `owners` / `status`。
     */
    accounts() {
        return this.ctx?.accounts?.() ?? [];
    }

    /**
     * 订阅全部事件
     *
     * 相当于 `this.ctx.on(null, handler)`。订阅随插件停用自动解除。
     *
     * ```js
     * this.observe((e) => this.cache.observe(e.raw));
     * ```
     *
     * @param {(e: import('../src/event/event.js').Event) => unknown} handler
     * @returns {() => void} 取消订阅
     */
    observe(handler) {
        return this.ctx?.on?.(null, handler) ?? (() => {});
    }

    /**
     * 托管资源：插件停用/卸载时自动释放
     *
     * ```js
     * this.effect(() => {
     *     const timer = setInterval(tick, 1000);
     *     return () => clearInterval(timer);
     * });
     * ```
     *
     * @param {() => void | (() => void)} factory 返回值作为清理函数
     * @returns {() => void} 提前释放
     */
    effect(factory) {
        return this.ctx?.effect?.(factory) ?? (() => {});
    }

    // ── 生命周期 ────────────────────────────────────────────
    // 五个钩子都可以不写；模块的同名钩子由框架驱动，覆盖时不需要 `super.onLoad()`。

    /** 规则已登记、尚未接收事件 */
    async onLoad() {}

    /** 插件已激活 */
    async onStart() {}

    /**
     * 暂停：框架已停事件与 SDK 定时器，插件清理自有资源
     *
     * 与 `onResume` 成对：这里取消的东西，恢复时要在 `onResume` 里重建。
     * 线程与内存状态不丢，不重跑 `onLoad` / `onStart`。
     */
    async onPause() {}

    /** 恢复：重建 `onPause` 里释放的资源（SDK 定时器由框架随后重建） */
    async onResume() {}

    /** 停用前（模块钩子按声明逆序执行，在类钩子之前） */
    async onStop() {}

    /**
     * 由框架调用，绑定上下文
     * @internal
     * @param {any} ctx
     */
    __attach(ctx) {
        this.ctx = ctx;
        return this;
    }
}

/**
 * 展开声明：类自己的 + 所有模块的，合并成一份 `spec`
 *
 * 规则按声明顺序追加；`event` / `priority` 三级回退（规则 → 模块 → 插件）。
 * @param {any} spec
 * @param {PluginApp[]} apps
 */
function buildSpec(spec, apps) {
    const rules = [
        ...(spec.rule ?? []),
        ...apps.flatMap((app) =>
            (app.rules ?? []).map((rule) => ({
                ...rule,
                event: rule.event ?? app.event ?? spec.event ?? 'message',
                priority: rule.priority ?? app.priority ?? spec.priority ?? 5000,
            }))
        ),
    ];

    return {
        title: spec.title ?? '',
        dsc: spec.dsc ?? '',
        event: spec.event ?? 'message',
        priority: spec.priority ?? 5000,
        // 插件列表里显示的子标题：类自己的 title 在最前，模块依次排列
        titles: unique([spec.title, ...apps.map((app) => app.title)]),
        apps,
        rule: rules,
        provides: unique([...(spec.provides ?? []), ...apps.flatMap((app) => app.provides ?? [])]),
        inject: unique([...(spec.inject ?? []), ...apps.flatMap((app) => app.inject ?? [])]),
        injectOptional: unique([...(spec.injectOptional ?? []), ...apps.flatMap((app) => app.injectOptional ?? [])]),
        // 默认配置文件声明：[{ source: 'config/default.yaml', target: 'api.yaml' }]
        configs: [...(spec.configs ?? []), ...apps.flatMap((app) => app.configs ?? [])].map((item) => ({
            source: String(item?.source ?? ''),
            target: String(item?.target ?? ''),
        })),
    };
}

/**
 * 功能模块
 *
 * `export default { … }` 出来的普通对象：元数据字段之外的所有字段都必须是函数，
 * 会被 `bind` 到插件实例。
 *
 * @typedef {Object} PluginApp
 * @property {string} [title] 子标题（插件列表里显示）
 * @property {string} [dsc] 模块描述
 * @property {string | string[]} [event] 本模块规则的默认事件
 * @property {number} [priority] 本模块规则的默认优先级
 * @property {Array<{ reg: string | RegExp, fnc: string | Function, event?: string, priority?: number }>} [rules]
 * @property {Array<{ cron: string, fnc: string | Function, name?: string }>} [task]
 * @property {Array<{ ms: number, fnc: string | Function, name?: string }>} [interval]
 * @property {Array<{ source: string, target: string }>} [configs]
 * @property {string[]} [provides]
 * @property {string[]} [inject]
 * @property {string[]} [injectOptional]
 * @property {(this: Plugin) => unknown | Promise<unknown>} [onLoad]
 * @property {(this: Plugin) => unknown | Promise<unknown>} [onStart]
 * @property {(this: Plugin) => unknown | Promise<unknown>} [onPause]
 * @property {(this: Plugin) => unknown | Promise<unknown>} [onResume]
 * @property {(this: Plugin) => unknown | Promise<unknown>} [onStop]
 */

/**
 * 依次执行功能模块的某个生命周期钩子
 *
 * `this` 绑定到插件实例。由框架调用，插件类不需要 `super.onLoad()`。
 * @param {PluginApp[]} apps
 * @param {'onLoad' | 'onStart' | 'onPause' | 'onResume' | 'onStop'} hook
 * @param {Plugin} plugin
 * @param {{ reverse?: boolean }} [options]
 */
export async function runAppHooks(apps, hook, plugin, options = {}) {
    const list = options.reverse ? [...(apps ?? [])].reverse() : (apps ?? []);
    for (const app of list) {
        const fn = app?.[hook];
        if (typeof fn === 'function') await fn.call(plugin);
    }
}

/** 去重并只保留非空字符串 */
function unique(list) {
    return [...new Set((Array.isArray(list) ? list : []).filter((item) => typeof item === 'string' && item))];
}
