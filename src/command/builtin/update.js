import { isUpdating, notifyOf, pullFrame, startUpdater } from '../../core/update.js';
import { logger } from '../../shared/logger/logger.js';
import { splitForceFlag } from '../../shared/util.js';
import * as lifecycle from '../../shared/lifecycle.js';
import { background, createLock } from '../job.js';

/**
 * `/update` 指令
 *
 * 拉取在主进程内完成：失败能直接回复，进程不必退出。
 * 拉到手之后只剩重启，交给 `scripts/update.js`（它负责拉起新进程、校验就绪、起不来则回滚）。
 *
 * 插件更新是另一条路径（拉取后蓝绿重载即可），见 `./plugin.js`。
 */

/** 本次进程内的互斥 */
const probing = createLock();

export const commands = [
    {
        name: 'update',
        usage: [
            '/update                       拉取框架更新并重启',
            '/update -f                    本地改动先备份到 stash，再强制拉取并重启',
        ],
        handler: (session, args) => updateFrame(session, { force: splitForceFlag(args).force }),
    },
];

/**
 * 拉取并触发框架更新
 *
 * @param {any} session
 * @param {{ pull?: Function, start?: Function, exit?: Function, updating?: Function,
 *   force?: boolean }} [deps]
 *   外部依赖可注入，供测试替换；默认用真实实现。`force` 对应 `/update -f`
 * @returns {Promise<void>}
 */
export async function updateFrame(session, deps = {}) {
    const pullUpdate = deps.pull ?? pullFrame;
    const start = deps.start ?? startUpdater;
    const force = deps.force === true;
    // 注意：不要用 `running` 命名 —— `job.js` 里有个同名集合，容易看混
    const alreadyUpdating = deps.updating ?? isUpdating;
    const leave = deps.exit ?? (lifecycle.ready() ? lifecycle.exit : null);
    // 进程内互斥只管本次执行；pm2 下主进程不退出，还必须看磁盘状态，
    // 否则会并发拉起第二次拉取，两个 git 进程抢同一个仓库。
    // 先查状态再抢锁，抢到后提前 return 会泄漏锁。
    if (alreadyUpdating() || !probing.tryAcquire()) {
        await session.reply('框架更新进行中，请稍后重试（助手异常退出时约 5 分钟后自动放行）');
        return;
    }

    // 回执放进后台任务：放在外面 await，一旦发送抛错就再也不会释放锁
    background(async () => {
        try {
            const result = await pullUpdate({ force });
            if (!result.ok || !result.changed) {
                await session.reply(result.summary);
                // 失败时改动已经进了 stash，必须告诉用户去哪找
                if (result.stashed) {
                    await session.reply('本地改动已备份到 git stash（git stash list 可查看）');
                }
                return;
            }

            // 先回执再让位：进程被停掉后已经发不出消息了
            await session.reply(result.summary);

            // 代码已落地；proc 模式必须能让出进程，否则助手拉不起新进程，
            // 旧进程会跟新进程抢单实例锁。先检查再拉起助手，不能先拉起再报错。
            const pm2 = process.env.pm_id !== undefined;
            if (!pm2 && !leave) {
                // 强制更新已备份过本地改动，即使不重启也要告诉用户去哪找回
                if (result.stashed) {
                    await session.reply('本地改动已备份到 git stash（git stash list 可查看）');
                }
                await session.reply('代码已更新，但当前环境不支持自动重启，请手动重启');
                return;
            }

            // 强制更新备份过本地改动：告知 stash 位置，否则用户不知道去哪找回
            if (result.stashed) {
                await session.reply('本地改动已备份到 git stash（git stash list 可查看）');
            }
            await session.reply('已完成更新，正在重启.....');

            // 代码已落地；从这一刻开始只有重启会失败，失败必须让人知道
            let handled;
            try {
                // 重启后新进程要主动告知触发者：记录「哪个账号、哪个会话」
                const notify = notifyOf(session);
                handled = start({ prev: result.prev, commits: result.commits, notify });
            } catch (error) {
                logger.error(`更新后重启失败: ${error instanceof Error ? error.message : error}`);
                await session.reply('代码已更新，但重启未能触发，请手动重启');
                return;
            }

            // pm2 有守护方：主进程保持运行，由助手调 `pm2 restart`，不需要让位。
            // 其余情况助手要先拉起新进程，旧进程必须先消失，否则会互相抢单实例锁。
            if (handled.mode === 'pm2') return;

            await leave('收到 /update：交由重启助手接管');
        } finally {
            probing.release();
        }
    }, '框架更新');
}
