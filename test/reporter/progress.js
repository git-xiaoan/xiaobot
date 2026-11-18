/**
 * 测试进度报告器
 *
 * 每个测试文件跑完输出一行：
 *   [3/23] test/unit/adapters-mock.test.js   成功  28 项, 202ms
 * 全部结束后输出汇总与失败详情。
 */
import path from 'node:path';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const gray = (t) => paint('90', t);
const red = (t) => paint('31', t);
const green = (t) => paint('32', t);
const yellow = (t) => paint('33', t);

/** 相对 cwd 的短路径 */
function shortName(file) {
    if (!file) return '';
    const rel = path.relative(process.cwd(), file);
    return rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : file;
}

/** 时长格式化 */
function formatDuration(ms) {
    if (ms == null) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

/** 补齐宽度，中文按两列计 */
function padEnd(text, width) {
    let len = 0;
    for (const ch of text) {
        len += /[\u4e00-\u9fff]/.test(ch) ? 2 : 1;
    }
    return text + ' '.repeat(Math.max(0, width - len));
}

/** 心跳间隔：超过该时长没有事件就提示一次，便于区分「在跑」和「卡死」 */
const HEARTBEAT_MS = Number(process.env.TEST_HEARTBEAT_MS) || 10000;

export default async function* progress(source) {
    const total = Number(process.env.TEST_FILE_TOTAL) || 0;
    const failures = [];
    let index = 0;
    /** 已宣告开始的文件，同一文件只打一次 */
    const announced = new Set();
    /** 已开跑但未出结果的文件 */
    const running = new Set();

    /** 最近一次事件时刻，心跳据此判断静默时长 */
    let lastEventAt = Date.now();
    const startedAt = Date.now();

    /**
     * 心跳：直接写 stdout 而不是 yield
     *
     * 生成器在 await 事件时无法同时产出，而「卡住」恰恰表现为长时间无事件，
     * 因此用定时器旁路输出。只在有文件未完成时才提示。
     */
    const heartbeat = setInterval(() => {
        if (!running.size) return;
        const silent = Math.round((Date.now() - lastEventAt) / 1000);
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        const names = [...running].map(shortName).join(', ');
        process.stdout.write(`${gray(`… 仍在运行 ${elapsed}s（静默 ${silent}s）：${names}`)}\n`);
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    try {
        for await (const event of source) {
            lastEventAt = Date.now();
            const { type, data } = event;

            /** 单个用例失败：收集详情，结束后统一展示 */
            if (type === 'test:fail' && data.details?.type === 'test') {
                const error = data.details.error;
                failures.push({
                    file: data.file,
                    name: data.name,
                    message: error?.message || error?.cause?.message || '',
                });
            }

            /**
             * 文件首次出现：先打一行，长耗时用例才不至于静默
             *
             * Node 的 test:summary 只在该文件跑完后才发，E2E 单个文件可能要跑
             * 一分钟以上；没有开始行时，用户无法区分「正在跑」和「卡住」。
             *
             * 措辞用「已调度」而非「运行中」：即使 concurrency=1，Node 也会
             * 提前把所有文件的 test:start 发出来，说「运行中」会是误报。
             */
            if (data?.file && !announced.has(data.file)) {
                announced.add(data.file);
                running.add(data.file);
                const counter = total ? `[${announced.size}/${total}]` : `[${announced.size}]`;
                yield `${gray(counter)} ${padEnd(shortName(data.file), 40)} ${gray('已调度')}\n`;
            }

            if (type !== 'test:summary') continue;
            const counts = data.counts ?? {};

            /** 无 file 字段的是全局汇总 */
            if (!data.file) {
                const elapsed = formatDuration(data.duration_ms);
                const parts = [`用例 ${counts.tests ?? 0}`, green(`通过 ${counts.passed ?? 0}`)];
                parts.push(counts.failed ? red(`失败 ${counts.failed}`) : gray('失败 0'));
                if (counts.skipped) parts.push(yellow(`跳过 ${counts.skipped}`));
                if (counts.cancelled) parts.push(red(`取消 ${counts.cancelled}`));
                if (counts.todo) parts.push(gray(`待办 ${counts.todo}`));

                yield `\n${parts.join('  ')}  ${gray(`总耗时 ${elapsed}`)}\n`;

                if (failures.length) {
                    yield `\n${red(`失败详情（${failures.length}）`)}\n`;
                    for (const item of failures) {
                        yield `  ${red('✗')} ${shortName(item.file)} ${gray('›')} ${item.name}\n`;
                        if (item.message) yield `    ${gray(item.message.split('\n')[0])}\n`;
                    }
                }
                continue;
            }

            /** 单文件完成 */
            running.delete(data.file);
            index++;
            const ok = !counts.failed;
            const counter = total ? `[${index}/${total}]` : `[${index}]`;
            const name = padEnd(shortName(data.file), 40);
            const detail = `${counts.tests ?? 0} 项, ${formatDuration(data.duration_ms)}`;

            yield `${gray(counter)} ${name} ${ok ? green('成功') : red('失败')}  ${gray(detail)}\n`;
        }
    } finally {
        clearInterval(heartbeat);
    }
}
