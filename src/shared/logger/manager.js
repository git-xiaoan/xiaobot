import { mkdirSync } from 'node:fs';
import log4js from 'log4js';
import { logger } from './logger.js';
import { LOGS_DIR } from '../paths.js';

/** 级别 → ANSI 前景色，与 log4js 默认配色一致 */
const LEVEL_COLOUR = {
    trace: 34,
    debug: 36,
    info: 32,
    warn: 33,
    error: 31,
    fatal: 35,
};

/** 补零 */
function pad(value, width = 2) {
    return String(value).padStart(width, '0');
}

/**
 * 时间：控制台只要时分秒毫秒，文件带上日期
 * @param {Date} date
 * @param {boolean} withDate
 */
function formatTime(date, withDate) {
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
    if (!withDate) return time;
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

/**
 * 拼一行日志：`[时间][级别] 内容`（归属信息写在内容里）
 *
 * @param {any} logEvent
 * @param {{ withDate?: boolean, colour?: boolean }} [options]
 */
function formatLine(logEvent, { withDate = false, colour = false } = {}) {
    const level = String(logEvent.level);
    const head = `[${formatTime(logEvent.startTime, withDate)}][${level}]`;
    const body = logEvent.data.map((item) => String(item)).join(' ');

    const code = colour ? LEVEL_COLOUR[level.toLowerCase()] : 0;
    return code ? `\u001b[${code}m${head}\u001b[0m ${body}` : `${head} ${body}`;
}

/**
 * 注册自定义 layout
 *
 * log4js 6 的 appender 只接受 `layout: { type }`，函数写法不支持。
 * 模块加载时执行一次。
 */
log4js.addLayout(
    'xiaobot',
    (config = {}) =>
        (logEvent) =>
            formatLine(logEvent, { withDate: Boolean(config.withDate), colour: Boolean(config.colour) })
);

/**
 * 日志管理
 *
 * 负责 log4js 的初始化与生命周期：级别、appender、滚动文件、关闭。
 *
 * - `load()` 幂等，重复调用直接返回；
 * - `load()` 把自身注册为日志单例的写入端。
 *
 * 输出位置固定：控制台 + `data/logs/xiaobot.log`（按天滚动，保留 `keepDays` 天）。
 */
export class LogManager {
    #loaded = false;
    /** @type {{ before?: () => void, after?: () => void } | null} */
    #terminal = null;

    /**
     * 初始化日志
     *
     * @param {string} [level] 日志级别，取 `kernel.logLevel`；`off` 表示完全静默（不写文件）
     * @param {number} [keepDays] 日志保留天数，取 `kernel.logKeepDays`
     * @returns {this}
     */
    load(level = 'info', keepDays) {
        if (this.#loaded) return this;

        /** @type {Record<string, any>} */
        const appenders = {
            console: {
                type: 'stdout',
                // 前三段按级别着色，内容不着色
                layout: { type: 'xiaobot', colour: true },
            },
        };
        const active = ['console'];

        // off：既不输出也不建目录
        if (level !== 'off') {
            const dir = LOGS_DIR;
            mkdirSync(dir, { recursive: true });
            // 保留策略全权交给 log4js：它在滚动时按 numBackups 删掉旧文件
            const keep = Number.isInteger(keepDays) && keepDays > 0 ? keepDays : 0;
            appenders.file = {
                type: 'dateFile',
                filename: `${dir}/xiaobot.log`,
                pattern: 'yyyy-MM-dd',
                keepFileExt: true,
                compress: false,
                // numBackups 不含当前文件，因此是 keepDays - 1（为 0 时只留当前文件）
                numBackups: keep ? keep - 1 : undefined,
                // 文件里不要颜色码，带上日期便于事后对齐阅读
                layout: { type: 'xiaobot', withDate: true },
            };
            active.push('file');
        }

        log4js.configure({
            appenders,
            categories: {
                default: { appenders: active, level },
                // 只显示不落盘：给「输出就是日志」的回显用（`/log`），见 `Logger.display`。
                // 固定在 info：`/log` 不该因为把级别调成 warn 就查不到东西；off 时仍然静默
                display: { appenders: ['console'], level: level === 'off' ? 'off' : 'info' },
            },
        });

        // 日志不再按模块分流，归属写进内容；两个 category 只是「是否落盘」的差别
        logger.use(this);
        this.#loaded = true;
        return this;
    }

    /**
     * 写入一条日志（`Logger` 的 writer 接口）
     *
     * 注册了终端装饰器时，写前擦掉提示符行、写后重绘。
     * `options.file === false` 时不落盘，只走控制台。
     *
     * @param {string} level
     * @param {string} message 已格式化的内容
     * @param {{ file?: boolean }} [options]
     */
    write(level, message, options = {}) {
        const target = options.file === false ? log4js.getLogger('display') : log4js.getLogger();
        this.#terminal?.before?.();
        try {
            target[level](message);
        } finally {
            this.#terminal?.after?.();
        }
    }

    /**
     * 注册终端装饰器
     *
     * @param {{ before?: () => void, after?: () => void } | null} terminal
     */
    useTerminal(terminal) {
        this.#terminal = terminal;
        return this;
    }

    /** 是否已初始化 */
    get loaded() {
        return this.#loaded;
    }

    /** 关闭日志（测试与优雅退出时调用） */
    async close() {
        if (!this.#loaded) return;
        await new Promise((resolve) => log4js.shutdown(() => resolve()));
        this.#loaded = false;
    }
}

/** 进程内唯一的日志管理实例 */
export const logmanager = new LogManager();
