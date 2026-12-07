import { Bot } from '../core/account/bot.js';
import { Event } from '../event/event.js';
import { TriggerPriority } from '../event/trigger-table.js';
import { extractText } from '../shared/message/message.js';
import { ConfigError } from '../shared/errors.js';
import { logger } from '../shared/logger/logger.js';
/**
 * 内核指令注册表
 *
 * 与 `src/action/` 的协议动作不是一层：动作是程序调用，
 * 指令是人在聊天里敲的文本，统一形如 `/plugin restart test`。
 *
 * 约定：前缀固定半角斜线、指令名小写英文，参数按空格切分。
 */
export class CommandRegistry {
    /** @type {Map<string, { name: string, handler: Function }>} */
    #commands = new Map();

    /**
     * 注册一条指令
     * @param {{ name: string, handler: (session: any, args: string[]) => any }} options
     */
    register({ name, handler }) {
        const key = String(name ?? '')
            .trim()
            .toLowerCase();
        if (!NAME_PATTERN.test(key)) {
            throw new TypeError(`指令名只能是小写英文（当前为 ${String(name)}）`);
        }
        if (typeof handler !== 'function') {
            throw new TypeError(`指令 ${key} 的 handler 必须是函数`);
        }
        // 同名静默覆盖会让 /help 列出两条却只有一条生效，按代码写错处理
        if (this.#commands.has(key)) throw new ConfigError(`指令重复注册: ${key}`);
        this.#commands.set(key, { name: key, handler });
        return this;
    }

    /** 取一条指令 */
    get(name) {
        return this.#commands.get(String(name ?? '').toLowerCase()) ?? null;
    }

    /** 全部指令，按注册顺序 */
    list() {
        return [...this.#commands.values()];
    }

    /** 已注册的指令数 */
    get size() {
        return this.#commands.size;
    }

    /**
     * 解析消息文本
     *
     * `/plugin restart test` → `{ name: 'plugin', args: ['restart', 'test'] }`
     * 不是斜线指令、或指令名不是小写英文时返回 `null`。
     *
     * @param {string} text
     * @returns {{ name: string, args: string[] } | null}
     */
    static parse(text) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed.startsWith(PREFIX)) return null;

        const [head, ...args] = trimmed.slice(PREFIX.length).split(/\s+/);
        const name = head.toLowerCase();
        if (!NAME_PATTERN.test(name)) return null;
        return { name, args };
    }

    /**
     * 挂到全局触发表
     *
     * 用最高优先级（`TriggerPriority.KERNEL`）且不传递：命中即拦住后续插件。
     * 主人判定跟随**收到消息的那个账号**。
     *
     * @param {{ add: Function }} triggers
     * @param {{ getApp: () => any }} options
     * @returns {() => void} 取消挂载
     */
    mount(triggers, { getApp }) {
        return triggers.add({
            owner: 'kernel-command',
            priority: TriggerPriority.KERNEL,
            filter: 'message',
            test: (event) => {
                const parsed = CommandRegistry.parse(extractText(event.message ?? []));
                if (!parsed) return null;
                // 不是内核指令，留给插件
                return this.#commands.has(parsed.name) ? parsed : null;
            },
            handler: async (event, meta, parsed) => {
                const command = this.#commands.get(parsed.name);

                const session = this.#createSession(event, meta, getApp);
                if (!session) {
                    logger.warn(`收到 /${parsed.name}，但没有可用的发送账号`);
                    return;
                }

                if (!session.account.isOwner(event.user_id)) {
                    const who = `${session.account.id} / ${event.self?.platform ?? '?'}:${event.user_id ?? '?'}`;
                    logger.warn(`${who} 不是该账号的主人，拒绝 /${parsed.name}`);
                    await session.reply('无权限：仅限本账号主人');
                    return;
                }

                try {
                    await command.handler(session, parsed.args);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    logger.error(`/${parsed.name} 执行失败: ${message}`);
                    await session.reply(`执行失败：${message}`);
                }
            },
        });
    }

    /**
     * 把原始 v12 事件包成可回复的会话
     *
     * 复用 `Event` / `Bot`，回复语义与插件一致。
     * @param {any} rawEvent
     * @param {any} meta
     * @param {() => any} getApp
     */
    #createSession(rawEvent, meta, getApp) {
        const app = getApp();
        const account = app.accounts.getBySelf(rawEvent.self);
        if (!account) return null;

        const bot = new Bot({
            accountId: account.id,
            dispatcher: app.dispatcher,
            accounts: app.accounts,
            origin: 'Command', // 指令回复的日志归属
        });
        const event = new Event({ event: rawEvent, meta, bot, account });

        return {
            event,
            app,
            account,
            bot,
            reply: (message, options) => event.reply(message, options),
        };
    }
}

/** 指令前缀：固定半角斜线 */
const PREFIX = '/';

/** 指令名：小写英文开头，允许数字、下划线、短横线 */
const NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;
