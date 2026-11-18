import { createInterface, clearLine, cursorTo } from 'node:readline';
import { logmanager } from '../../../shared/logger/manager.js';
import { executeCommand } from './dispatch.js';

/**
 * 控制台 REPL
 *
 * 仅在 TTY 环境启动；`stop()` 会关闭 readline，可重复调用。
 *
 * 提示符与日志共用 stdout：启动时把自己登记为日志器的终端装饰器，
 * 日志写前擦行、写后重绘，避免日志接在 `> ` 后面。
 */
export class MockConsole {
    #rl = null;
    #host;
    /** 指令串行队列：粘贴多行时按顺序执行，不丢指令 */
    #chain = Promise.resolve();

    /**
     * @param {{ host: any, output?: (text: string) => void }} options
     */
    constructor(options) {
        this.#host = options.host;
        this.write = options.output ?? ((text) => process.stdout.write(`${text}\n`));
    }

    /** 是否正在运行 */
    get running() {
        return Boolean(this.#rl);
    }

    start() {
        if (this.#rl) return this;

        this.#rl = createInterface({
            input: process.stdin,
            output: process.stdout,
            prompt: '> ',
            terminal: true,
        });

        this.#rl.on('line', (line) => {
            // 串行执行：readline 可能在同一个 tick 里吐出多行（粘贴场景），
            // 这里排队而不是拒绝，否则粘贴的指令会被丢弃
            this.#chain = this.#chain.then(() => this.#run(line));
        });

        // Ctrl+C 必须转回进程信号
        //
        // 终端模式下 stdin 是 raw mode，`^C` 只是一个字节（0x03），不会再变成
        // 进程级 SIGINT；readline 自己接管它 —— 没有本监听就静默 `close()`，
        // 于是「按一下控制台没了、进程还在跑」，看着像卡死。
        // 交回框架统一的退出流程，才有「收到 SIGINT，正在退出…」这一行。
        this.#rl.on('SIGINT', () => {
            process.emit('SIGINT');
        });

        this.#rl.on('close', () => {
            this.#rl = null;
        });

        // 先登记装饰器，保证紧接的首条日志也能正确擦行/重绘
        logmanager.useTerminal(this);
        this.write('控制台已启动，输入 /help 查看可用指令。');
        return this;
    }

    /** 日志写前：擦掉提示符行 */
    before() {
        if (!this.#rl) return;
        clearLine(process.stdout, 0);
        cursorTo(process.stdout, 0);
    }

    /** 日志写后：重绘提示符 */
    after() {
        this.#rl?.prompt();
    }

    /**
     * 输出一行（控制台指令的回显）
     * @param {string} text
     */
    output(text) {
        this.write(text);
    }

    async #run(line) {
        try {
            const feedback = await executeCommand(this.#host, line);
            if (feedback) this.output(feedback);
        } catch (error) {
            this.output(`指令执行失败：${error instanceof Error ? error.message : error}`);
        }
    }

    /** 等待队列排空（测试与优雅退出用） */
    async drain() {
        await this.#chain;
    }

    stop() {
        const rl = this.#rl;
        this.#rl = null;
        logmanager.useTerminal(null);
        if (rl) rl.close();
    }
}
