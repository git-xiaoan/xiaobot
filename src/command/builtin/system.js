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

/** 失败插件最多逐个列出几个 */
const MAX_FAILED_LISTED = 5;

/** 一行最多 30 个半角宽度，`✕ ` 占 2，名字留 28 */
const NAME_WIDTH = 28;

export const commands = [
    {
        name: 'status',
        usage: ['/status                       查看系统与框架运行状态'],
        handler: (session, _args, { app }) => report(session, app),
    },
    {
        name: 'restart',
        usage: ['/restart                      重启框架'],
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
 * 每行不超过 15 个中文字符（约 30 个半角宽度），窄屏消息不会折行。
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
    const degraded = accounts.filter((account) => account.status === 'degraded').length;

    const plugins = app.plugins?.list?.() ?? [];
    const countOf = (state) => plugins.filter((item) => item.state === state).length;
    // running 覆盖 active 与 started，与 /plugin list 的口径一致
    const running = plugins.filter((item) => item.running).length;
    const paused = countOf('paused');
    const disabled = countOf('disabled');
    const failed = plugins.filter((item) => item.state === 'failed').map((item) => item.id);
    // resolved / loaded / draining 这类过渡态：不单独列，但要比总数对得上
    const other = plugins.length - running - paused - disabled - failed.length;

    // 四类固定列出（全 0 也保留，方便看基线）；过渡态合计归入「其他」，非零才出现
    const states = [`运${running}`, `停${paused}`, `禁${disabled}`, `败${failed.length}`];
    if (other > 0) states.push(`其他${other}`);

    const lines = [
        `xiaobot v${VERSION}`,
        `node ${process.version}`,
        `${process.platform}/${process.arch} · ${cores}核 · PID ${process.pid}`,
        `已运行 ${formatDuration(uptimeSec * 1000)}`,
        '',
        `CPU    ${cpuPercent.toFixed(1)}%`,
        `内存   ${mb(mem.rss)}`,
        `堆     ${mb(mem.heapUsed)}/${mb(mem.heapTotal)}`,
        `外部   ${mb(mem.external)}`,
        '',
        `适配   ${adapters}个`,
        `账号   ${online}/${accounts.length}${degraded ? `（降级${degraded}）` : ''}`,
        `插件   ${plugins.length}个`,
        `       ${states.join(' ')}`,
    ];

    // 失败插件只列前 5 个：名字才能定位到要处理的那个，全列会把消息撑爆
    if (failed.length) {
        lines.push('');
        for (const id of failed.slice(0, MAX_FAILED_LISTED)) {
            lines.push(`✕ ${clip(id)}`);
        }
        if (failed.length > MAX_FAILED_LISTED) {
            lines.push(`  共 ${failed.length} 个，见 /plugin list`);
        }
    }

    if (isUpdating()) lines.push('', '框架更新进行中');
    return lines.join('\n');
}

/** 单个字符的显示宽度：CJK 与全角按 2，其余按 1 */
const charWidth = (ch) => (ch.charCodeAt(0) > 0x2e80 ? 2 : 1);

/** 整串的显示宽度 */
function widthOf(text) {
    let sum = 0;
    for (const ch of text) {
        sum += charWidth(ch);
    }
    return sum;
}

/**
 * 按显示宽度截断，超出部分用 `***` 代替
 *
 * 插件名可能中英混排，按字符数截会让中文名超宽。
 */
function clip(text, max = NAME_WIDTH) {
    if (widthOf(text) <= max) return text;
    const budget = max - 3; // 给 `***` 留位置
    let out = '';
    let used = 0;
    for (const ch of text) {
        const step = charWidth(ch);
        if (used + step > budget) break;
        out += ch;
        used += step;
    }
    return `${out}***`;
}

/** 字节 → MB 文本（紧凑，不带空格） */
function mb(bytes) {
    return `${Math.round(bytes / MB)}MB`;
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
