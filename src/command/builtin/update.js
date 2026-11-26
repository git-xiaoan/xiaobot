import { checkFrame, isUpdating, startUpdater } from '../../core/update.js';
import * as lifecycle from '../../shared/lifecycle.js';
import { background, createLock } from '../job.js';

/**
 * `/update` 指令
 *
 * 只探测，不拉取：真正的拉取 / 重启 / 就绪校验 / 回滚在 `scripts/update.js` 里完成，
 * 因为那些动作不能交给「即将被杀掉的进程」做。
 *
 * 插件更新是另一条路径（拉取后蓝绿重载即可），见 `./plugin.js`。
 */

/** 本次进程内的互斥 */
const probing = createLock();

export const commands = [
    {
        name: 'update',
        usage: ['/update                   探测框架更新，有变化则重启更新'],
        handler: (session, _args, { app }) => updateFrame(session, { app }),
    },
];

/**
 * 探测并触发框架更新
 *
 * @param {any} session
 * @param {{ check?: Function, start?: Function, exit?: Function, updating?: Function }} [deps]
 *   外部依赖可注入，供测试替换；默认用真实实现
 * @returns {Promise<void>}
 */
export async function updateFrame(session, deps = {}) {
    const check = deps.check ?? checkFrame;
    const start = deps.start ?? startUpdater;
    // 注意：不要用 `running` 命名 —— `job.js` 里有个同名集合，容易看混
    const alreadyUpdating = deps.updating ?? isUpdating;
    const leave = deps.exit ?? (lifecycle.ready() ? lifecycle.exit : null);

    // 进程内互斥只管本次执行；pm2 下主进程不退出，还必须看磁盘状态，
    // 否则会拉起第二个助手抢同一个仓库。先查状态再抢锁，抢到后提前 return 会泄漏锁。
    if (alreadyUpdating() || !probing.tryAcquire()) {
        await session.reply('框架更新进行中，请稍后重试（助手异常退出时约 5 分钟后自动放行）');
        return;
    }

    // 回执放进后台任务：放在外面 await，一旦发送抛错就再也不会释放锁
    background(async () => {
        try {
            await session.reply('正在检查框架更新…');
            const result = await check();
            if (!result.ok || !result.changed) {
                await session.reply(result.summary);
                return;
            }

            // 先回执再让位：进程被停掉后已经发不出消息了
            await session.reply(`${result.summary}，即将重启`);
            const handled = start({ prev: result.prev, commits: result.commits });

            // pm2 有守护方：主进程保持运行，拉取失败时就是零停机，不需要让位。
            // 其余情况助手要先拉起新进程，旧进程必须先消失，否则会互相抢单实例锁。
            if (handled.mode === 'pm2') return;

            if (!leave) {
                await session.reply('当前环境不支持自动重启，需手动重启');
                return;
            }
            await leave('收到 /update：交由更新助手接管');
        } finally {
            probing.release();
        }
    }, '框架更新');
}
