/**
 * 日志
 *
 * 单例模块：任意位置 `import { logger }` 即可用。签名与 `console` 一致，
 * 多参数按空格拼接，`Error` 取堆栈、对象走 JSON。
 *
 * 写进内容的归属信息由调用方自己加（如 `mock 连接断开`）；
 * 时间与级别由 `manager.js` 的 layout 补。
 *
 * 写入端由 `LogManager`（主线程）或 postMessage 适配器（worker）通过 `use()` 注入，
 * 各线程有独立模块图，需各自 `use()` 一次。
 *
 * @typedef {{ write: (level: string, message: string, options?: { file?: boolean }) => void }} LogWriter
 */

/** 支持的级别（与 log4js 对齐） */
const LEVELS = Object.freeze(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

export class Logger {
    /** @type {LogWriter} */
    #writer;

    /**
     * @param {LogWriter} writer
     */
    constructor(writer) {
        if (typeof writer?.write !== 'function') throw new TypeError('Logger 需要 writer.write');
        this.#writer = writer;
    }

    /** 替换写入端（每个线程启动时调用一次） */
    use(writer) {
        if (typeof writer?.write !== 'function') throw new TypeError('Logger 需要 writer.write');
        this.#writer = writer;
        return this;
    }

    trace(...args) {
        this.#emit('trace', args);
    }

    debug(...args) {
        this.#emit('debug', args);
    }

    info(...args) {
        this.#emit('info', args);
    }

    warn(...args) {
        this.#emit('warn', args);
    }

    error(...args) {
        this.#emit('error', args);
    }

    fatal(...args) {
        this.#emit('fatal', args);
    }

    /** `console.log` 的直觉别名：等同于 info */
    log(...args) {
        this.#emit('info', args);
    }

    /**
     * 只显示不落盘
     *
     * 给「输出就是日志」的回显用（如 `/log`）：终端/控制台看得到，日志文件里不留。
     * 否则每查一次就会把同一大段文本再写进日志，越查越长。
     *
     * @param {...unknown} args
     */
    display(...args) {
        this.#emit('info', args, { file: false });
    }

    /**
     * @param {string} level
     * @param {unknown[]} args 内容片段，空格连接
     * @param {{ file?: boolean }} [options]
     */
    #emit(level, args, options = {}) {
        if (!LEVELS.includes(level)) throw new TypeError(`未知日志级别: ${level}`);
        this.#writer.write(level, args.map(format).join(' '), options);
    }
}

/**
 * 内容转一行文本
 *
 * 字符串原样；Error 取堆栈；其它对象 JSON 序列化；数组以空格连接。
 * @param {unknown} value
 */
function format(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack ?? value.message;
    if (value === null || value === undefined) return String(value);
    if (Array.isArray(value)) return value.map(format).join(' ');
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch {
            return String(value);
        }
    }
    return String(value);
}

/** 进程（或线程）内唯一的日志器；未注入写入端时静默丢弃 */
export const logger = new Logger({ write: () => {} });
