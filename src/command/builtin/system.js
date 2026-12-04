import os from 'node:os';
import { isUpdating, notifyOf, startUpdater } from '../../core/update.js';
import * as lifecycle from '../../shared/lifecycle.js';
import { VERSION } from '../../shared/version.js';

/**
 * 系统指令：`/status`、`/restart`
 *
 * 只读运行状态与触发重启，不碰插件、不改配置。
 */

const MB = 1024 * 1024;

export const commands = [
    {
        name: 'status',
        usage: ['/status                   查看系统与框架运行状态'],
        handler: (session, _args, { app }) => report(session, app),
    },
    {
        name: 'restart',
        usage: ['/restart                  重启框架'],
        handler: (session) => restart(session),
    },
];

/** `/status` */
async function report(session, app) {
    await session.reply(formatStatus(app));
}

/**
 * 重启框架
 *
 * @param {any} session
 * @param {{ updating?: Function, start?: Function }} [deps] 可注入，供测试
 */
export async function restart(session, deps = {}) {
    const updating = deps.updating ?? isUpdating;
    const start = deps.start ?? startUpdater;

    // 更新进行中挂重启会打断正在进行的拉取或回滚
    if (updating()) {
        await session.reply('框架更新进行中，无法重启');
        return;
    }

    const mode = process.env.pm_id !== undefined ? 'pm2' : 'proc';
    if (mode === 'proc' && !lifecycle.ready()) {
        await session.reply('当前环境不支持自动重启，需手动重启');
        return;
    }

    await session.reply('正在重启框架…');
    // 交给重启助手（它负责拉起新进程并等待就绪），本进程随即让位。
    // 不传 commits：纯重启的播报是「重启完成」而不是「更新成功」
    start({ notify: notifyOf(session) });
    if (mode === 'proc') await lifecycle.exit('收到 /restart：交由重启助手');
    // pm2 模式下助手会调 `pm2 restart`，主进程由守护方停掉，这里不需要额外动作
}

/**
 * 组装状态文本
 *
 * CPU 取进程累计值除以运行时长：跨 worker 线程也能反映真实占用，
 * 不为了一个瞬时值去做阻塞式采样。
 *
 * @param {any} app
 * @returns {string}
 */
export function formatStatus(app) {
    const mem = process.memoryUsage();
    const uptimeSec = process.uptime();
    const cpu = process.cpuUsage();
    const cores = os.cpus().length || 1;
    // cpuUsage 单位是微秒（user + system 各自累计）
    const cpuPercent = uptimeSec > 0 ? ((cpu.user + cpu.system) / 1e6 / uptimeSec) * 100 : 0;

    const adapters = app.adapters?.size ?? 0;
    const accounts = app.accounts?.list?.() ?? [];
    const online = accounts.filter((account) => account.online).length;

    const plugins = app.plugins?.list?.() ?? [];
    const active = plugins.filter((item) => item.state === 'active').length;
    const failed = plugins.filter((item) => item.state === 'failed').length;

    const lines = [
        `xiaobot v${VERSION}  ·  node ${process.version}  ·  ${process.platform}/${process.arch}`,
        `运行 ${formatDuration(uptimeSec * 1000)}  ·  PID ${process.pid}  ·  ${cores} 核`,
        '',
        `CPU   ${cpuPercent.toFixed(1)}%（进程累计，${cores} 核实均 ${(cpuPercent / cores).toFixed(1)}%）`,
        `内存  进程 ${mb(mem.rss)}  ·  JS 堆 ${mb(mem.heapUsed)}/${mb(mem.heapTotal)}  ·  外部 ${mb(mem.external)}`,
        '',
        `适配器 ${adapters} 个  ·  账号 ${online}/${accounts.length} 在线`,
        `插件 ${plugins.length} 个（运行 ${active} · 失败 ${failed}）`,
    ];
    if (isUpdating()) lines.push('', '框架更新进行中');
    return lines.join('\n');
}

/** 字节 → MB 文本 */
function mb(bytes) {
    return `${Math.round(bytes / MB)} MB`;
}

/**
 * 毫秒 → 人读时长
 * @param {number} ms
 */
function formatDuration(ms) {
    const totalSec = Math.floor(ms / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;

    if (days) return `${days}天${hours}小时`;
    if (hours) return `${hours}小时${minutes}分`;
    if (minutes) return `${minutes}分${seconds}秒`;
    return `${seconds}秒`;
}
