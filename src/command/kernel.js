import * as log from './builtin/log.js';
import * as plugin from './builtin/plugin.js';
import * as system from './builtin/system.js';
import * as update from './builtin/update.js';

/** 指令模块清单：顺序即 `/help` 里的显示顺序 */
const MODULES = [system, log, plugin, update];

/**
 * 内核指令装配
 *
 * 本文件只做组装：把各指令模块登记进注册表，并按模块自述生成 `/help`。
 * 新增指令 = 在 `builtin/` 下新建或扩展一个模块，然后往 `MODULES` 里加一行，
 * 不必维护任何手写的中央清单。
 *
 * 目录约定：
 * - 本目录（`src/command/`）只放基础设施：`kernel` 装配、`registry` 注册表、`job` 公共设施
 * - `builtin/` 收纳全部内置指令，一个模块一个文件，互不引用
 *
 * 模块约定（每个指令模块导出）：
 * - `commands`: `[{ name, usage, handler(session, args, { app }) }]`
 *   `usage` 是 `/help` 里显示的那一行，写清参数与作用
 *
 * 只有收到消息的那个账号的 `owner` 名单能触发。
 *
 * @param {import('./registry.js').CommandRegistry} registry
 * @param {() => any} getApp 惰性取 App
 */
export function registerKernelCommands(registry, getApp) {
    for (const mod of MODULES) {
        for (const command of mod.commands) {
            registry.register({
                name: command.name,
                handler: (session, args) => command.handler(session, args, { app: getApp() }),
            });
        }
    }

    registry.register({
        name: 'help',
        handler: async (session) => {
            await session.reply(formatHelp());
        },
    });

    return registry;
}

/**
 * 汇总各模块的 `usage`
 *
 * 帮助文本与指令定义放在同一个模块里，避免「加了指令忘了写帮助」。
 */
export function formatHelp() {
    const lines = ['可用指令（以 / 开头，仅主人可用）：', ''];
    for (const mod of MODULES) {
        for (const command of mod.commands) {
            for (const line of command.usage) {
                lines.push(`· ${line}`);
            }
        }
    }
    lines.push('', '· /help                     显示本帮助');
    return lines.join('\n');
}
