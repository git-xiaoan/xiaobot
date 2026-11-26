import { openSync, closeSync, readSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { LOGS_DIR } from '../../shared/paths.js';

/**
 * `/log` 指令：查看最新日志
 *
 * 只读当天日志文件 `data/logs/xiaobot.log` 的末尾，不跨历史文件检索。
 *
 * 只发文本：合并转发不是 OneBot v12 标准段，内置指令面向全部适配器，
 * 不能依赖某个平台的扩展段。总量压在 500 字内，多了也看不过来。
 *
 * 读取逻辑放在本模块而非 `shared/logger/manager.js`：那个模块只负责「写」，
 * 为一条查询指令给 logger 加 IO 代码属于职责错位。
 */

/** 单条消息字符上限 */
export const MAX_CHARS = 500;
/** 末尾读取字节上限：500 字最多 2KB（全中文），读 8KB 留足余量 */
const READ_MAX_BYTES = 8 * 1024;

/** 当天日志文件（日期滚动后的旧文件不在查询范围） */
const LOG_FILE = path.join(LOGS_DIR, 'xiaobot.log');

export const commands = [
    {
        name: 'log',
        usage: ['/log                      查看最新日志（500 字内）'],
        handler: (session) => show(session),
    },
];

/** 展示日志 */
async function show(session) {
    const text = readTail();
    if (!text) {
        await session.reply(`日志文件不存在或为空：${LOG_FILE}`);
        return;
    }
    await session.reply(text);
}

/**
 * 读日志文件末尾，总长不超过 `maxChars` 字
 *
 * 只读尾部字节再按行切分：日志一天下来可能几十 MB，取最后几行没必要全读。
 * 从最新一行往前装，装不下就停 —— 日志看的是最近发生了什么，宁可少给旧行。
 *
 * @param {number} [maxChars]
 * @param {string} [file] 日志文件，缺省用当天的 `xiaobot.log`（测试可注入）
 * @returns {string} 空串表示文件不存在、为空或读不出来
 */
export function readTail(maxChars = MAX_CHARS, file = LOG_FILE) {
    if (!existsSync(file)) return '';

    let text;
    let fromMiddle = false;
    try {
        const size = statSync(file).size;
        if (!size) return '';
        const start = Math.max(0, size - READ_MAX_BYTES);
        // 从中间开始读时首行大概率被截断，稍后要丢掉
        fromMiddle = start > 0;
        const fd = openSync(file, 'r');
        try {
            const buffer = Buffer.alloc(size - start);
            if (buffer.length) readSync(fd, buffer, 0, buffer.length, start);
            text = buffer.toString('utf8');
        } finally {
            closeSync(fd);
        }
    } catch {
        return '';
    }

    const lines = text.split(/\r?\n/).filter(Boolean);
    if (fromMiddle) lines.shift();

    // 从新往旧累加，超预算就停
    const picked = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        const cost = lines[i].length + 1; // 行内容 + 换行
        if (used + cost > maxChars) {
            // 最新一行自己就超限：截断它，至少让用户看到最新的内容
            if (!picked.length) picked.push(lines[i].slice(0, maxChars));
            break;
        }
        used += cost;
        picked.push(lines[i]);
    }
    return picked.reverse().join('\n');
}
