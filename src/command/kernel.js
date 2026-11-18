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
 * /plugin info <id>       单个插件详情
 * ```
 *
 * 只有收到消息的那个账号的 `owner` 名单能触发。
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

            const instance = await plugins[action](id);
            await session.reply(`${instance.id} -> ${instance.state}`);
        },
    });

    return registry;
}

/** 子命令 → PluginManager 方法 */
const VERBS = new Map([
    ['list', 'list'],
    ['enable', 'enable'],
    ['disable', 'disable'],
    ['pause', 'pause'],
    ['resume', 'resume'],
    ['restart', 'reload'],
    ['reload', 'reload'],
    ['info', 'info'],
]);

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
        '· /plugin info <id>        详情',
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
