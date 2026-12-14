import { messageOf } from './util.js';

/** 上线通知里列出的核心指令 */
const CORE_COMMANDS = [
    ['/status', '查看运行状态'],
    ['/plugin list', '插件列表'],
    ['/update', '更新框架'],
    ['/restart', '重启框架'],
    ['/log', '查看日志'],
    ['/help', '查看全部指令'],
];

/**
 * 上线通知正文
 * @param {{ userId: string, version: string }} info
 * @returns {string}
 */
export function welcomeText({ userId, version }) {
    const lines = [`账号 ${userId} 已上线，xiaobot-v${version}`, '', '核心指令：'];
    for (const [name, desc] of CORE_COMMANDS) {
        lines.push(`${name.padEnd(14)}${desc}`);
    }
    return lines.join('\n');
}

/**
 * 向每个在线账号的主人发送上线通知
 *
 * 只发私聊：主人的平台与账号一致，不必在配置里再写一遍。
 * 失败只记日志——播报是附加信息，不能因为它让刚启动的服务挂掉。
 * @param {{ logger: any, accounts: Array<any>, botOf: (id: string) => any, version: string }} deps
 * @returns {Promise<number>} 实际发出的条数
 */
export async function announceOnline({ logger, accounts, botOf, version }) {
    let sent = 0;
    for (const account of accounts) {
        if (!account.online || !account.owners.length) continue;
        for (const ownerId of account.owners) {
            try {
                const bot = botOf(account.id);
                if (!bot) continue;
                await bot.sendPrivate(ownerId, welcomeText({ userId: account.self.user_id, version }));
                sent += 1;
            } catch (error) {
                logger.warn(`账号 ${account.id} 上线通知发送失败（${ownerId}）: ${messageOf(error)}`);
            }
        }
    }
    return sent;
}
