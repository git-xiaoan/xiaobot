import { HELP_TEXT } from './help.js';
import { parseCommand } from './parse.js';
import { changeContext, changeSender, describeContext } from './session.js';
import { recall, say, sayWithMention, sayWithReply } from './message.js';
import { emitEvent } from './event.js';
import { friendCommand } from './friend.js';
import { groupCommand } from './group.js';
import { describeWorld } from './world.js';

/**
 * Mock 控制台指令分发
 *
 * 以 `/` 开头视为控制台指令，其余内容直接作为消息发给当前会话。
 * 控制台认识就执行，不认识则退化为消息，因此控制台指令优先于同名插件命令。
 */

/** 指令名 → 处理函数 */
const COMMANDS = {
    help: () => HELP_TEXT,
    h: () => HELP_TEXT,
    '?': () => HELP_TEXT,

    quit: (host) => {
        host.quit();
        return '';
    },
    q: (host) => {
        host.quit();
        return '';
    },
    exit: (host) => {
        host.quit();
        return '';
    },

    ctx: (host) => describeContext(host),
    whoami: (host) => describeContext(host),

    cd: (host, args) => changeContext(host, args),
    as: (host, args) => changeSender(host, args),

    say: (host, args, text) => say(host, text),
    at: (host, args, text) => sayWithMention(host, args, text),
    reply: (host, args, text) => sayWithReply(host, args, text),
    recall: (host, args) => recall(host, args),

    ev: (host, args, text) => emitEvent(host, args, text),

    friend: (host, args) => friendCommand(host, args),
    group: (host, args) => groupCommand(host, args),

    mock: (host) => describeWorld(host),

    reset: (host) => {
        host.reset();
        return '模拟数据已重置';
    },
};

/**
 * 执行一条输入
 *
 * @param {{
 *   world: import('../state.js').MockWorld,
 *   self: { platform: string, user_id: string },
 *   getContext: () => { detailType: string, groupId?: string, userId: string, guildId?: string, channelId?: string },
 *   setContext: (patch: Record<string, any>) => void,
 *   getSender: () => string,
 *   setSender: (userId: string) => void,
 *   emit: (event: any) => void,
 *   reset: () => void,
 *   persist: () => void,
 *   quit: () => void,
 * }} host
 * @param {string} line
 * @returns {Promise<string>} 反馈文本（空串表示无输出）
 */
export async function executeCommand(host, line) {
    const { command, args, text } = parseCommand(line);
    if (!command) return '';

    const handler = COMMANDS[command];
    const feedback = handler ? await handler(host, args, text) : await say(host, line.trim());

    // 指令是唯一会改写场景的入口，改完就落盘一次（不再靠定时器）
    host.persist?.();
    return feedback;
}

export { HELP_TEXT, parseCommand };
export { MockConsole } from './console.js';
