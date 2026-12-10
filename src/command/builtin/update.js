import { finishUpdate, isUpdating, notifyOf, pullFrame, startUpdater } from '../../core/update.js';
import { installDeps } from '../../shared/deps.js';
import { logger } from '../../shared/logger/logger.js';
import { ROOT } from '../../shared/paths.js';
import { splitForceFlag } from '../../shared/util.js';
import { background, createLock } from '../job.js';

/**
 * `/update` 指令
 *
 * 拉取在主进程内完成：失败能直接回复，进程不必退出。
 * 拉到代码之后分两种情况：
 *
 * - pm2 后台运行：交给 `scripts/update.js` 调 `pm2 restart`，并校验就绪、失败回滚；
 * - 前台运行（开发/调试）：**不自动重启**，只提示手动重启，旧代码继续在内存里跑。
 *
 * 插件更新是另一条路径（拉取后蓝绿重载即可），见 `./plugin.js`。
 */

/** 本次进程内的互斥 */
const probing = createLock();

export const commands = [
    {
        name: 'update',
        usage: [
            '/update                       拉取框架更新（前台不重启，pm2 自动重启）',
            '/update -f                    本地改动先备份到 stash，再强制拉取',
        ],
        handler: (session, args) => updateFrame(session, { force: splitForceFlag(args).force }),
    },
];

/**
 * 拉取并触发框架更新
 *
 * @param {any} session
 * @param {{ pull?: Function, start?: Function, finish?: Function, updating?: Function,
 *   force?: boolean }} [deps]
 *   外部依赖可注入，供测试替换；默认用真实实现。`force` 对应 `/update -f`
 * @returns {Promise<void>}
 */
export async function updateFrame(session, deps = {}) {
    const pullUpdate = deps.pull ?? pullFrame;
    const start = deps.start ?? startUpdater;
    const finish = deps.finish ?? finishUpdate;
    const force = deps.force === true;
    // 注意：不要用 `running` 命名 —— `job.js` 里有个同名集合，容易看混
    const alreadyUpdating = deps.updating ?? isUpdating;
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

            // 先回执再动手：pm2 下进程马上会被停掉，之后已经发不出消息了
            await session.reply(result.summary);

            // 强制更新备份过本地改动：无论是否重启都要告诉用户去哪找回
            if (result.stashed) {
                await session.reply('本地改动已备份到 git stash（git stash list 可查看）');
            }

            // 前台启动（无 pm_id）一般是开发或运维调试：不自动重启，
            // 旧代码继续在内存里跑。必须写终态，否则状态停在 running
            // 会把后续 /update、/restart 挡住 5 分钟。
            if (process.env.pm_id === undefined) {
                // 新版本可能增删依赖：不装的话用户手动重启会起不来
                const installed = await installDeps(ROOT);
                finish({ commits: result.commits });
                if (!installed.ok) {
                    logger.error(`依赖安装失败: ${installed.detail || installed.reason}`);
                    await session.reply(`依赖安装失败（${installed.detail || installed.reason}），请手动处理后重启`);
                    return;
                }
                logger.info('代码已更新，请手动重启');
                await session.reply('代码已更新，请手动重启');
                return;
            }

            await session.reply('已完成更新，正在重启.....');

            // 代码已落地；从这一刻开始只有重启会失败，失败必须让人知道
            try {
                // 重启后新进程要主动告知触发者：记录「哪个账号、哪个会话」
                start({ prev: result.prev, commits: result.commits, notify: notifyOf(session) });
            } catch (error) {
                logger.error(`更新后重启失败: ${error instanceof Error ? error.message : error}`);
                // 代码已经在磁盘上，不能因为重启没触发就把状态永远卡在 running
                finish({ commits: result.commits });
                await session.reply('代码已更新，但重启未能触发，请手动重启');
            }
        } finally {
            probing.release();
        }
    }, '框架更新');
}
