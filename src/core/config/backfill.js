/**
 * 用户配置的默认字段补齐
 *
 * 用户层 `config/` 里的文件是启动时按需复制的快照，**不随版本更新**。框架升级后
 * 默认文件新增的字段，用户层不会有 —— 读盘时靠「默认层打底」能保证程序正确，
 * 但用户看不见有哪些新字段可用。
 *
 * 这里做的是「把它写进去」：只在文件**末尾追加**缺失的顶层键（连同默认层那段注释），
 * 不改动任何已有行。选择追加而非原地插入，是为了不碰用户的排版 —— 代价是新增字段
 * 不落在原本的语义位置上，因此用一个显眼的区块标题隔开。
 */

import { appendFile, readFile } from 'node:fs/promises';
import { isMap, parseDocument } from 'yaml';

/** 追加区块的标题行：让用户一眼看出这些字段是自动加的 */
const SECTION_TITLE = '# ── 以下为升级后新增的默认配置（可修改或删除）──';

/**
 * 找出用户层缺失的顶层键
 *
 * 只比顶层：嵌套对象缺子键也能靠读盘合并补上，但把一行插进别人的嵌套结构里
 * 语法风险太大（缩进、列表位置、锚点），因此不做。
 *
 * @param {string} userText 用户文件原文
 * @param {string} defaultText 默认文件原文
 * @returns {{ missing: string[], appended: string }} `appended` 是可直接追加的文本
 */
export function missingDefaults(userText, defaultText) {
    const userDoc = parseDocument(userText);
    const defaultDoc = parseDocument(defaultText);

    // 用户文件解析失败时不动它：读盘那边会报出真正的语法错误
    if (userDoc.errors.length || defaultDoc.errors.length) return { missing: [], appended: '' };

    // 只给「对象」补顶层键。用户若把模块写成了列表或标量，追加键值会直接把文件弄坏，
    // 而且这种类型错该由读盘报出明确错误，不能被补齐行为掩盖。
    // 默认层是列表的（accounts.yaml）同样跳过：列表没有「顶层键」可言。
    if (userDoc.contents !== null && !isMap(userDoc.contents)) return { missing: [], appended: '' };
    if (!isMap(defaultDoc.contents)) return { missing: [], appended: '' };

    // 纯注释或空文件解析出的 `contents` 是 null：视为「一个键都没写」，全部要补
    const existing = new Set(
        (userDoc.contents?.items ?? [])
            .map((item) => (typeof item.key?.value === 'string' ? item.key.value : null))
            .filter((key) => key !== null)
    );

    const defaultEntries = defaultDoc.contents.items ?? [];
    const missing = [];
    const chunks = [];

    for (const item of defaultEntries) {
        const key = item.key?.value;
        if (typeof key !== 'string' || existing.has(key)) continue;
        missing.push(key);
        chunks.push(blockOf(defaultText, item));
    }

    if (!missing.length) return { missing, appended: '' };

    return { missing, appended: `\n${SECTION_TITLE}\n${chunks.join('\n\n')}\n` };
}

/**
 * 取默认文件里某个顶层键的原始文本块（含它上面那段注释）
 *
 * 用节点自身的 range 切片，不重新序列化：注释、缩进、引号风格都与默认文件一致。
 * yaml 的 range 是 `[start, valueEnd, nodeEnd]`：**取第三项**才包含行尾注释
 * （`x: 1 # 说明`）；取第二项会把注释丢掉。nodeEnd 不会越到下一个键。
 *
 * @param {string} text 默认文件原文
 * @param {any} item 该键的 YAML 节点
 * @returns {string}
 */
function blockOf(text, item) {
    const valueRange = item.value?.range;
    const keyRange = item.key.range;
    const end = valueRange ? (valueRange[2] ?? valueRange[1]) : keyRange[2] ?? keyRange[1];

    // 注释挂在 key.commentBefore 上，原文里位于 keyStart 之前的连续注释行
    const comment = commentText(text, keyRange[0], item.key.commentBefore);

    return `${comment}${text.slice(keyRange[0], end)}`.trimEnd();
}

/**
 * 取紧邻键之前的那段注释原文
 *
 * `commentBefore` 会把上方所有注释（含挂在文件头的说明、中间的空行）一起给出，
 * 但只有紧贴键的那一段（最后一次空行之后）属于该字段。因此先按空行切开取最后一段，
 * 再按行数从 `before` 末尾回溯，取原文（保留缩进与原始 `#` 位置）。
 *
 * @param {string} text 默认文件原文
 * @param {number} keyStart 键的起始偏移
 * @param {string | null} commentBefore
 * @returns {string}
 */
function commentText(text, keyStart, commentBefore) {
    if (!commentBefore) return '';

    // 按空行分段，末段才是这个字段自己的说明
    const blocks = commentBefore.split(/\n\s*\n/);
    const expected = blocks[blocks.length - 1].split('\n').length;

    const lines = text.slice(0, keyStart).split('\n');
    // 最后一项是键所在行之前的空串，跳过
    const collected = [];
    for (let index = lines.length - 2; index >= 0 && collected.length < expected; index -= 1) {
        if (!lines[index].trim().startsWith('#')) break;
        collected.unshift(lines[index]);
    }
    return collected.length === expected ? `${collected.join('\n')}\n` : '';
}

/**
 * 把缺失的默认字段追加到用户文件末尾
 *
 * 任何异常都不抛给调用方：补齐只是便利功能，不该影响启动。
 *
 * @param {string} userFile
 * @param {string} defaultFile
 * @returns {Promise<string[]>} 补上的键名（空数组表示无需改动）
 */
export async function backfillDefaults(userFile, defaultFile) {
    try {
        const [userText, defaultText] = await Promise.all([
            readFile(userFile, 'utf8'),
            readFile(defaultFile, 'utf8'),
        ]);

        const { missing, appended } = missingDefaults(userText, defaultText);
        if (!missing.length) return [];

        // 末尾没换行时先补一个，避免新内容粘在最后一行上；空文件不需要
        const separator = userText.length && !userText.endsWith('\n') ? '\n' : '';
        await appendFile(userFile, `${separator}${appended}`, 'utf8');
        return missing;
    } catch {
        return [];
    }
}
