/** 控制台指令前缀 */
const COMMAND_PREFIX = '/';

/**
 * 解析一行控制台输入
 *
 * 规则：以 `/` 开头视为指令，否则整行作为消息正文（等价于 `/say`）。
 *
 * 注意：插件命令前缀默认也是 `/`，因此「未知指令」会退化为消息，
 * 由 `dispatch.js` 决定，这里只负责分词。
 *
 * @param {string} line
 * @returns {{ command: string, args: string[], text: string, isCommand: boolean }}
 */
export function parseCommand(line) {
    const raw = String(line ?? '').trim();
    if (!raw) return { command: '', args: [], text: '', isCommand: false };

    if (!raw.startsWith(COMMAND_PREFIX)) {
        return { command: 'say', args: [], text: raw, isCommand: false };
    }

    const body = raw.slice(COMMAND_PREFIX.length);
    const tokens = body.split(/\s+/);
    const command = tokens.shift() ?? '';
    // text 保留「指令名之后」的原始内容，方便带空格的正文
    const text = body.slice(command.length).trim();
    return { command, args: tokens, text, isCommand: true };
}

/**
 * 从 text 中切掉前 n 个 token，取出正文
 *
 * `/at 20001 你好` 的 text 是 `20001 你好`，切掉 1 个 token 得到 `你好`。
 * @param {string} text
 * @param {number} [count]
 */
export function bodyOf(text, count = 1) {
    let result = String(text ?? '');
    for (let index = 0; index < count; index += 1) {
        result = result.replace(/^\S+\s*/, '');
    }
    return result.trim();
}
