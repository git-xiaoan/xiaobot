import { checkFrame, isUpdating, startUpdater } from '../core/update.js';
import { formatPluginReport, pullPlugins } from '../core/plugin/update.js';
import { logger } from '../shared/logger/logger.js';
import * as lifecycle from '../shared/lifecycle.js';

/**
 * 内核指令
 *
 * 全部以斜线开头、英文小写，人在聊天里直接敲：
 *
 * ```
 * /plugin                 查看全部插件
 * /plugin list            同上
 * /plugin enable <id>     启用
 * /plugin disable <id>    禁用（释放线程）
 * /plugin pause <id>      暂停（保留内存状态）
 * /plugin resume <id>     恢复
 * /plugin restart <id>    重载（蓝绿切换，代次 +1）
 * /plugin update <id>     拉取插件远端更新并重载（`all` 更新全部）
 * /plugin info <id>       单个插件详情
 * /update                 拉取框架更新，有变化则重启
 * ```
 *
 * 只有收到消息的那个账号的 `owner` 名单能触发。
 *
 * 更新类指令耗时不可控（走网络），因此**先回执再后台执行**：
 * 事件总线的 handler 有超时限制，同步等待会被判失败。
 *
 * @param {import('./registry.js').CommandRegistry} registry
 * @param {() => any} getApp 惰性取 App
 */
export function registerKernelCommands(registry, getApp) {
    registry.register({
        name: 'plugin',
        handler: async (session, args) => {
            const [verb = 'list', ...rest] = args;
            const action = VERBS.get(verb.toLowerCase());
            const id = rest.join(' ').trim();

            if (!action) {
                await session.reply(usageText());
                return;
            }
            if (action !== 'list' && !id) {
                await session.reply(`用法：/plugin ${verb} <插件 ID>`);
                return;
            }

            const plugins = getApp().plugins;
            if (action === 'list') {
                await session.reply(formatList(plugins.list()));
                return;
            }
            if (action === 'info') {
                await session.reply(formatInfo(plugins.get(id)));
                return;
            }
            if (action === 'update') {
                await updatePlugins(session, plugins, id);
                return;
            }

            const instance = await plugins[action](id);
            await session.reply(`${instance.id} -> ${instance.state}`);
        },
    });

    registry.register({
        name: 'update',
        handler: async (session) => {
            await updateFrame(session);
        },
    });

    return registry;
}

/** 子命令 → PluginManager 方法（`update` 走单独流程，这里只用于识别） */
const VERBS = new Map([
    ['list', 'list'],
    ['enable', 'enable'],
    ['disable', 'disable'],
    ['pause', 'pause'],
    ['resume', 'resume'],
    ['restart', 'reload'],
    ['reload', 'reload'],
    ['update', 'update'],
    ['info', 'info'],
]);

// ── 更新 ──────────────────────────────────────────────────

/** 同一时刻只允许一个更新任务：并发拉同一个仓库会互相踩 */
const busy = { frame: false, plugins: false };

/** 在跑的后台任务（测试与退出时等待用） */
const running = new Set();

/**
 * 后台执行
 *
 * 不 await：指令 handler 有超时上限，网络操作必须脱离它。
 * 异常只记日志，不让它变成未处理的 rejection。
 */
function background(task) {
    const promise = Promise.resolve()
        .then(task)
        .catch((error) => logger.error(`更新任务异常: ${messageOf(error)}`));
    running.add(promise);
    void promise.finally(() => running.delete(promise));
    return promise;
}

/** 等待所有后台更新任务结束（测试与优雅退出用） */
export async function whenIdle() {
    while (running.size) await Promise.all([...running]);
}

/** 取一个插件的目录（仓库根）；插件不存在时返回 null */
function dirOf(plugins, id) {
    return plugins.get(id)?.manifest?.dir ?? null;
}

/**
 * 更新框架：探测 → 有更新则拉起一次性更新助手
 *
 * 不再由主进程自己 pull + 重启：主进程退出后就没代码能回滚了，
 * 且拉取期间的懒加载会读到「一半旧一半新」的模块图。
 *
 * @param {any} session
 * @param {{ check?: Function, start?: Function, exit?: Function }} [deps]
 *   三个外部依赖都可注入，供测试替换；默认用真实实现
 */
async function updateFrame(session, deps = {}) {
    const check = deps.check ?? checkFrame;
    const start = deps.start ?? startUpdater;
    // 注意：不要用 `running` 命名 —— 那是模块级的后台任务集合，重名会遮蔽它
    const alreadyUpdating = deps.updating ?? isUpdating;
    // 没有可注入的退出实现、且入口也没装清理函数时，只能提示手动重启
    const leave = deps.exit ?? (lifecycle.ready() ? lifecycle.exit : null);

    // `busy.frame` 只管本次函数执行；pm2 模式下助手在后台跑、主进程还活着，
    // 必须额外看磁盘状态，否则第二次触发会拉起第二个助手去抢同一个仓库
    if (busy.frame || alreadyUpdating()) {
        // 助手崩溃后状态会停在 running，5 分钟后自动放行；这里告诉用户怎么回事
        await session.reply('更新正在进行中，请稍候（若已确认没有更新在跑，等 5 分钟后再试）');
        return;
    }

    busy.frame = true;
    // 回执放进后台任务：放在这里 await，一旦发送抛错就再也不会释放 busy.frame
    background(async () => {
        try {
            await session.reply('正在检查框架更新…');
            const result = await check();
            if (!result.ok || !result.changed) {
                await session.reply(result.summary);
                return;
            }

            // 先回执再让位：进程被停掉后已经发不出消息了
            await session.reply(`${result.summary}，即将重启更新…`);
            const handled = start({ prev: result.prev, commits: result.commits });

            // pm2 有守护方：主进程保持运行，拉取失败时就是零停机，不需要让位。
            // 其余情况助手要先拉起新进程，旧进程必须先消失，否则会互相抢单实例锁。
            if (handled.mode === 'pm2') return;

            if (!leave) {
                await session.reply('当前环境不支持自动重启，请手动重启框架');
                return;
            }
            await leave('收到 /update：交由更新助手接管');
        } finally {
            busy.frame = false;
        }
    });
}

/**
 * 更新插件：拉取 → 重载有变化的
 *
 * `all` 更新全部已发现的插件；单个 ID 只更新那一个。
 * 拉取失败的插件保留旧实例，不影响其它插件。
 *
 * @param {any} session
 * @param {any} plugins
 * @param {string} target 插件 ID 或 `all`
 * @param {typeof pullPlugins} [pullFn] 可注入，供测试
 */
async function updatePlugins(session, plugins, target, pullFn = pullPlugins) {
    if (busy.plugins) {
        await session.reply('插件更新正在执行中，请稍候');
        return;
    }

    const all = target.toLowerCase() === 'all';
    if (!all && !plugins.get(target)) {
        await session.reply(`没有这个插件：${target}`);
        return;
    }

    const targets = all
        ? plugins.list().map((item) => ({ id: item.id, dir: dirOf(plugins, item.id) }))
        : [{ id: target, dir: dirOf(plugins, target) }];
    if (!targets.length) {
        await session.reply('没有已发现的插件');
        return;
    }

    busy.plugins = true;
    // 回执同样放进后台任务，避免发送失败时 busy.plugins 永久为 true
    background(async () => {
        try {
            await session.reply(`正在拉取 ${all ? `全部 ${targets.length} 个插件` : target} 的更新…`);
            const result = await pullFn(targets);
            await session.reply(formatPluginReport(result));

            // 只在代码确实变了才重载，避免无谓的线程重建
            const reloaded = [];
            for (const item of result.updated.filter((entry) => entry.changed)) {
                try {
                    await plugins.reload(item.id);
                    logger.info(`插件 ${item.id} 已重载（代次 ${plugins.get(item.id)?.generation}）`);
                    reloaded.push(item.id);
                } catch (error) {
                    logger.error(`插件 ${item.id} 重载失败: ${messageOf(error)}`);
                    reloaded.push(null);
                }
            }

            if (reloaded.length) {
                const ok = reloaded.filter(Boolean);
                const bad = result.updated.filter((entry) => entry.changed).length - ok.length;
                await session.reply(
                    `已重载 ${ok.length} 个插件${ok.length ? `：${ok.join(', ')}` : ''}` +
                        (bad > 0 ? `，${bad} 个重载失败（详见日志）` : '')
                );
            }
        } finally {
            busy.plugins = false;
        }
    });
}

/** 异常取消息 */
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}

export { updateFrame, updatePlugins };

/** 状态标记，一眼看出插件是否在跑 */
const MARKS = {
    active: '●',
    started: '◐',
    paused: '⏸',
    loaded: '◔',
    resolved: '·',
    draining: '◑',
    unloaded: '×',
    disabled: '○',
    failed: '✕',
};

function usageText() {
    return [
        '内核指令：',
        '· /plugin                  列出全部插件',
        '· /plugin enable <id>      启用',
        '· /plugin disable <id>     禁用',
        '· /plugin pause <id>       暂停（保留内存状态）',
        '· /plugin resume <id>      恢复',
        '· /plugin restart <id>     重载',
        '· /plugin update <id>      拉取更新并重载（all = 全部）',
        '· /plugin info <id>        详情',
        '· /update                  拉取框架更新（有变化则重启）',
    ].join('\n');
}

/**
 * 插件列表
 *
 * 插件名就是 ID（`package.json` 的 `name`），后面跟各子类的 `title`。
 * @param {Array<any>} list
 */
function formatList(list) {
    if (!list.length) return '没有已发现的插件';

    const lines = [`插件 ${list.length} 个：`];
    for (const item of list) {
        const mark = MARKS[item.state] ?? '?';
        const titles = item.titles?.length ? `  ${item.titles.join(' / ')}` : '';
        lines.push(`${mark} ${item.id}${titles}  v${item.version}  [${item.state}]`);
    }
    return lines.join('\n');
}

/**
 * 单个插件详情
 * @param {any} instance
 */
function formatInfo(instance) {
    if (!instance) return '没有这个插件';

    const { manifest } = instance;
    const lines = [
        `${instance.id}  v${manifest.version}  [${instance.state}]`,
        `标识 ${manifest.titles?.length ? manifest.titles.join(' / ') : '—'}`,
        `代次 ${instance.generation}`,
    ];
    if (manifest.description) lines.push(`描述 ${manifest.description}`);
    if (manifest.provides?.length) lines.push(`提供 ${manifest.provides.join(', ')}`);
    if (manifest.inject?.length) lines.push(`依赖 ${manifest.inject.join(', ')}`);
    if (manifest.dir) lines.push(`目录 ${manifest.dir}`);
    if (instance.error) lines.push(`错误 ${instance.error}`);
    return lines.join('\n');
}
