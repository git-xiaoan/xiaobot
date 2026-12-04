import * as log from './builtin/log.js';
import * as plugin from './builtin/plugin.js';
import * as system from './builtin/system.js';
import * as update from './builtin/update.js';

/** 指令模块清单：顺序即 `/help` 里的显示顺序 */
const MODULES = [system, log, plugin, update];

/**
 * 内核指令装配
 *
 * 只做组装：把 `builtin/` 下的指令模块登记进注册表，并按模块自述生成 `/help`。
 * 新增指令 = 新建一个模块 + 往 `MODULES` 加一行，不需要改中央清单。
 *
 * 目录约定：本目录只放基础设施（`kernel` / `registry` / `job`），
 * `builtin/` 收纳全部内置指令，一个模块一个文件、互不引用。
 *
 * 模块约定：导出 `commands: [{ name, usage, handler(session, args, { app }) }]`，
 * `usage` 即 `/help` 里那一行。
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
    lines.push('', '· /help                         显示本帮助');
    return lines.join('\n');
}
