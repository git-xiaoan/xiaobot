import { openSync, closeSync, readSync, statSync, existsSync, readdirSync, createReadStream } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { LOGS_DIR } from '../../shared/paths.js';

/**
 * `/log` 指令：查看最新日志，或按关键字检索历史日志
 *
 * 日志文件名由 log4js 的 dateFile 决定：当前文件 `xiaobot.log`，
 * 按天滚动出的历史文件形如 `xiaobot.2026-11-30.log`。
 * 检索只覆盖这两类文件（`xiaobot*.log`），`service.log` / `update.log` 不按天滚动、量小，不在范围。
 *
 * 只发文本：合并转发不是 OneBot v12 标准段，内置指令面向全部适配器，
 * 不能依赖某个平台的扩展段。
 *
 * 读取逻辑放在本模块而非 `shared/logger/manager.js`：那个模块只负责「写」，
 * 为一条查询指令给 logger 加 IO 代码属于职责错位。
 */

/** 超出预算时的提示语，预算要为它留位置 */
const OVERFLOW_NOTE = '\n（已达展示上限，只显示最近的部分；缩小关键字可获得更精确的结果）';

/** UTF-8 下最宽的常见字符（中文）占 3 字节 */
const BYTES_PER_CHAR = 3;

/**
 * 末尾读取窗口：由字符上限自动算
 *
 * 需要装下 `maxChars` 个字（每字最多 3 字节），再留同样大小给被截断的首行与换行，
 * 因此取两倍。这样上限配多大窗口就跟着多大，不会因为字节数不够而少给内容。
 *
 * @param {number} maxChars 字符上限
 * @returns {number} 字节数
 */
function readWindowOf(maxChars) {
    // 上限缺失时按保守值算，避免 NaN 让整个读窗口失效
    const chars = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 4000;
    return chars * BYTES_PER_CHAR * 2;
}

/** 当天日志文件（刚过午夜、或当天还没写日志时会为空） */
const LOG_FILE = path.join(LOGS_DIR, 'xiaobot.log');

/** 历史日志文件名：`xiaobot.log` 与 `xiaobot.<日期>.log` */
const LOG_NAME_RE = /^xiaobot(?:\.[\d-]+)?\.log$/;

export const commands = [
    {
        name: 'log',
        usage: [
            '/log                          查看最新日志',
            '/log <关键字>                 在历史日志中检索包含该关键字的行',
        ],
        handler: (session, args = []) => show(session, args),
    },
];

/**
 * 回复日志内容
 *
 * 一律 `silent`：回复内容就是日志本身，再写回日志会自我复制，
 * 每查一次就多一份同样的大块文本，很快把有效日志挤掉。
 *
 * @param {Object} session
 * @param {string} text
 */
function reply(session, text) {
    return session.reply(text, { silent: true });
}

/** 有参数走检索，没有参数看末尾 */
async function show(session, args) {
    const maxChars = maxCharsOf(session);
    const keyword = String(args.join(' ')).trim();
    if (keyword) {
        await search(session, keyword, maxChars);
        return;
    }

    const text = readLatest(maxChars);
    if (!text) {
        await reply(session, `日志文件不存在或为空：${LOGS_DIR}`);
        return;
    }
    await reply(session, text);
}

/**
 * 读最近一份有内容的日志
 *
 * 先读当天文件；刚过午夜还没写日志、或把级别调成 off 时它是空的，
 * 这时回退到最近的滚动文件。`logFiles()` 已按修改时间从新到旧排列。
 *
 * @param {number} maxChars 字符上限
 * @param {string} [dir] 日志目录，测试可注入
 * @returns {string} 空串表示所有文件都不存在或为空
 */
export function readLatest(maxChars, dir = LOGS_DIR) {
    for (const file of logFiles(dir)) {
        const text = readTail(maxChars, file);
        if (text) return text;
    }
    return '';
}

/**
 * 取当前会话的单条消息上限
 *
 * 平台各自有限制（Telegram 4096、Discord 2000……），超长会让整条消息发不出去，
 * 所以预算跟着适配器实例的 `message_max_chars` 走；该值由适配器 yaml 提供，
 * 这里直接取用。
 *
 * @param {Object} session - 指令会话
 * @returns {number}
 */
export function maxCharsOf(session) {
    const { account, app } = session;
    // 实例可能因启动失败被摘掉（账号仍在表里），回落到保守值而不是抛 TypeError
    const instance = app.config.instances?.[account.adapterId];
    const limit = instance?.message_max_chars;
    return Number.isInteger(limit) && limit > 0 ? limit : 4000;
}

/**
 * 列出全部日志文件，最新在前
 *
 * 按修改时间排序而不是文件名：当前文件 `xiaobot.log` 的日期不在名字里，
 * 只比文件名会让它排到历史文件之间。
 *
 * @param {string} [dir] 日志目录，测试可注入
 * @returns {string[]}
 */
function logFiles(dir = LOGS_DIR) {
    let names;
    try {
        names = readdirSync(dir).filter((name) => LOG_NAME_RE.test(name));
    } catch {
        return [];
    }
    return names
        .map((name) => {
            const file = path.join(dir, name);
            try {
                return { file, at: statSync(file).mtimeMs };
            } catch {
                return null;
            }
        })
        .filter(Boolean)
        .sort((a, b) => b.at - a.at)
        .map((item) => item.file);
}

/**
 * 按关键字检索历史日志
 *
 * 逐行匹配、最新在前累加，预算与「查看末尾」共用同一上限。
 * 用流式读取而不是整份读入：日志可能几十 MB，一次性读进内存没必要。
 *
 * @param {Object} session - 指令会话
 * @param {string} keyword - 关键字（忽略大小写）
 * @param {number} maxChars - 单条消息字符上限
 */
async function search(session, keyword, maxChars) {
    const files = logFiles();
    if (files.length === 0) {
        await reply(session, `日志文件不存在：${LOGS_DIR}`);
        return;
    }

    const head = `包含「${keyword}」的日志（最新在前，共检索 ${files.length} 个文件）：`;
    // 标题与超限提示也要占位，预算先扣掉
    const budget = Math.max(0, maxChars - head.length - OVERFLOW_NOTE.length);
    const needle = keyword.toLowerCase();
    const picked = [];
    let used = 0;
    let overflow = false;

    for (const file of files) {
        // 只要最近的部分：每行至少占 1 字，budget + 2 行足够判定是否超限，
        // 不设上限的话，「INFO」这类关键字会把整份日志的行都堆进内存
        const lines = await matchLines(file, needle, budget + 2);
        // 文件内由旧到新；整体要最新在前，故倒序追加
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            const cost = line.length + 1;
            if (used + cost > budget) {
                // 单条命中就超限：截断它，否则会被误报成「未找到」
                if (!picked.length) picked.push(line.slice(0, budget));
                overflow = true;
                break;
            }
            used += cost;
            picked.push(line);
        }
        if (overflow) break;
    }

    if (picked.length === 0) {
        await reply(session, `未找到包含「${keyword}」的日志（已检索 ${files.length} 个文件）`);
        return;
    }

    const text = [head, ...picked].join('\n') + (overflow ? OVERFLOW_NOTE : '');
    // 关键字极长时标题本身就超限，整条消息仍发不出去，这里再夹一道
    await reply(session, text.slice(0, maxChars));
}

/**
 * 流式读取一个文件里包含关键字的行
 *
 * `limit` 只保留**最后**多少条命中（即文件里最新的那些）：命中行可能很多，
 * 全量留在内存里没有意义——调用方只需要最近的部分。
 *
 * @param {string} file - 日志文件
 * @param {string} needle - 已小写的关键字
 * @param {number} [limit] 最多保留的命中行数；0 或缺省表示不限
 * @returns {Promise<string[]>} 命中行（文件内顺序，由旧到新）
 */
export function matchLines(file, needle, limit = 0) {
    const keep = Number.isInteger(limit) && limit > 0 ? limit : 0;
    return new Promise((resolve) => {
        const hits = [];
        // 超出一倍再批量裁，避免每行都 splice
        const push = (line) => {
            hits.push(line);
            if (keep && hits.length > keep * 2) hits.splice(0, hits.length - keep);
        };
        const done = () => resolve(keep && hits.length > keep ? hits.slice(-keep) : hits);

        const stream = createReadStream(file, { encoding: 'utf8' });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        // 读取失败按「这个文件没有命中」处理：单个文件损坏不该让整条指令失败
        rl.on('line', (line) => {
            if (line.toLowerCase().includes(needle)) push(line);
        });
        rl.on('close', done);
        rl.on('error', done);
        stream.on('error', () => {
            rl.close();
            done();
        });
    });
}

/**
 * 读日志文件末尾，总长不超过 `maxChars` 字
 *
 * 只读尾部字节再按行切分：日志一天下来可能几十 MB，取最后几行没必要全读。
 * 从最新一行往前装，装不下就停 —— 日志看的是最近发生了什么，宁可少给旧行。
 *
 * @param {number} maxChars 字符上限，取自适配器的 `message_max_chars`
 * @param {string} [file] 日志文件，缺省用当天的 `xiaobot.log`（测试可注入）
 * @returns {string} 空串表示文件不存在、为空或读不出来
 */
export function readTail(maxChars, file = LOG_FILE) {
    if (!existsSync(file)) return '';

    let text;
    let fromMiddle = false;
    try {
        const size = statSync(file).size;
        if (!size) return '';
        const start = Math.max(0, size - readWindowOf(maxChars));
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

    // 日志正文可能多行，空行也是原文的一部分，只去掉文件末尾换行产生的空行
    const lines = text.split(/\r?\n/);
    while (lines.length && !lines.at(-1)) lines.pop();
    if (fromMiddle) {
        const dropped = lines.shift();
        // 整份文件只有一行且长于读取窗口时，剩下的这半行就是最新内容，
        // 不能丢——否则会误报「文件为空」
        if (!lines.length && dropped) lines.push(dropped);
    }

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
