import { formatPluginReport, pullPlugins } from '../../core/plugin/update.js';
import { installDeps } from '../../shared/deps.js';
import { logger } from '../../shared/logger/logger.js';
import { messageOf, splitForceFlag } from '../../shared/util.js';
import { background, createLock } from '../job.js';

/**
 * `/plugin` 指令
 *
 * 子命令分三类：
 *
 * - 查：`list` / `info`
 * - 状态迁移：`enable` / `disable` / `pause` / `resume` / `restart`（转给 PluginManager）
 * - 更新：`update`（走网络，后台执行）
 */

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

/** 子命令 → 行为 */
const VERBS = new Map([
    ['list', { kind: 'list' }],
    ['info', { kind: 'info' }],
    ['update', { kind: 'update' }],
    ['enable', { kind: 'manage', method: 'enable' }],
    ['disable', { kind: 'manage', method: 'disable' }],
    ['pause', { kind: 'manage', method: 'pause' }],
    ['resume', { kind: 'manage', method: 'resume' }],
    ['restart', { kind: 'manage', method: 'reload' }],
    ['reload', { kind: 'manage', method: 'reload' }],
]);

/** 更新互斥：并发拉同一个仓库会互相踩 */
const updating = createLock();

export const commands = [
    {
        name: 'plugin',
        usage: [
            '/plugin                       列出全部插件',
            '/plugin list                  同上',
            '/plugin info <name>           单个插件详情',
            '/plugin enable <name>         启用',
            '/plugin disable <name>        禁用（释放线程）',
            '/plugin pause <name>          暂停（保留内存状态）',
            '/plugin resume <name>         恢复',
            '/plugin restart <name>        重载（蓝绿切换，代次 +1）',
            '/plugin update <name|all>     拉取更新，有变化则重载',
            '/plugin update <name|all> -f  本地改动先备份到 stash，再强制拉取',
        ],
        handler: run,
    },
];

/**
 * 执行 /plugin
 * @param {any} session
 * @param {string[]} args
 * @param {{ app: any }} context
 */
async function run(session, args, { app }) {
    const [verb = 'list', ...rest] = args;
    const action = VERBS.get(String(verb).toLowerCase());
    // 开关可出现在任意位置：先摘掉再拼插件名
    const { force, rest: names } = splitForceFlag(rest);
    const id = names.join(' ').trim();

    if (!action) {
        await session.reply(usageText());
        return;
    }
    if (action.kind !== 'list' && !id) {
        await session.reply(`用法：/plugin ${verb} <插件名>`);
        return;
    }

    const plugins = app.plugins;
    if (action.kind === 'list') {
        await session.reply(formatList(plugins.list()));
        return;
    }
    if (action.kind === 'info') {
        await session.reply(formatInfo(plugins.get(id)));
        return;
    }
    if (action.kind === 'update') {
        await updatePlugins(session, plugins, id, undefined, force);
        return;
    }

    // 与 info / update 保持同一句提示，不让 PluginManager 抛「未知的插件」出去
    if (!plugins.get(id)) {
        await session.reply(`插件不存在：${id}`);
        return;
    }

    const instance = await plugins[action.method](id);
    await session.reply(`${instance.id} → ${instance.state}`);
}

/** 帮助文本取自本模块的 `usage`，新增指令不必改中央清单 */
function usageText() {
    return ['插件指令：', ...commands[0].usage.map((line) => `· ${line}`)].join('\n');
}

/**
 * 更新插件：拉取 → 重载有变化的
 *
 * `all` 更新全部已发现的插件；单个插件名只更新那一个。
 * 拉取失败的插件保留旧实例，不影响其它插件。
 *
 * @param {any} session
 * @param {any} plugins
 * @param {string} target 插件名或 `all`
 * @param {typeof pullPlugins} [pullFn] 可注入，供测试
 * @param {boolean} [force] 先备份工作区改动再拉取
 */
export async function updatePlugins(session, plugins, target, pullFn = pullPlugins, force = false) {
    if (!updating.tryAcquire()) {
        await session.reply('插件更新进行中');
        return;
    }

    const all = target.toLowerCase() === 'all';
    if (!all && !plugins.get(target)) {
        updating.release();
        await session.reply(`插件不存在：${target}`);
        return;
    }

    const targets = all
        ? plugins.list().map((item) => ({ id: item.id, dir: dirOf(plugins, item.id) }))
        : [{ id: target, dir: dirOf(plugins, target) }];
    if (!targets.length) {
        updating.release();
        await session.reply('未发现任何插件');
        return;
    }

    // 回执放进后台任务：放在外面 await，一旦发送抛错就再也不会释放锁
    background(async () => {
        try {
            // 拉取会改动插件目录并触发目录重扫；整段包进手动作用域，
            // 逐个重载期间不让重扫插进来（否则后续重载会被「重扫进行中」拒绝）
            await plugins.manual(async () => {
                await session.reply(`正在拉取更新：${all ? `全部 ${targets.length} 个插件` : target}`);
                const result = await pullFn(targets, { force });
                await session.reply(formatPluginReport(result));

                // 只在代码确实变了才重载，避免无谓的线程重建
                const changed = result.updated.filter((entry) => entry.changed);
                const reloaded = [];
                for (const item of changed) {
                    // 新版本可能增删依赖：装不上就不重载，保留旧实例继续跑
                    const dir = dirOf(plugins, item.id);
                    if (dir) {
                        const deps = await installDeps(dir);
                        if (!deps.ok) {
                            logger.error(`插件 ${item.id} 依赖安装失败: ${deps.detail || deps.reason}`);
                            continue;
                        }
                    }
                    try {
                        await plugins.reload(item.id);
                        logger.info(`插件 ${item.id} 已重载（代次 ${plugins.get(item.id)?.generation}）`);
                        reloaded.push(item.id);
                    } catch (error) {
                        logger.error(`插件 ${item.id} 重载失败: ${messageOf(error)}`);
                    }
                }

                if (changed.length) {
                    const failed = changed.length - reloaded.length;
                    await session.reply(
                        `已重载 ${reloaded.length} 个插件${reloaded.length ? `：${reloaded.join(', ')}` : ''}` +
                            (failed > 0 ? `，${failed} 个重载失败（详见日志）` : '')
                    );
                }
            });
        } catch (error) {
            // 后台任务里的异常本身不会回复用户（如重扫进行中进不了手动作用域）
            await session.reply(`插件更新失败：${messageOf(error)}`);
            throw error;
        } finally {
            updating.release();
        }
    }, '插件更新');
}

/** 取一个插件的目录（仓库根）；插件不存在时返回 null */
function dirOf(plugins, id) {
    return plugins.get(id)?.manifest?.dir ?? null;
}

/**
 * 插件列表
 *
 * 插件名就是 ID（`package.json` 的 `name`），后面跟各子类的 `title`。
 * @param {Array<any>} list
 */
function formatList(list) {
    if (!list.length) return '未发现任何插件';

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
    if (!instance) return '插件不存在';

    const manifest = instance.manifest ?? {};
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
