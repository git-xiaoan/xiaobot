/**
 * 用户配置缺失字段补齐
 *
 * 用户层文件是首次启动时的快照，不随插件升级更新；读盘时靠默认层合并能保证程序正确，
 * 但用户看不见有哪些新字段。这里把默认层新增的**顶层键**追加到文件末尾（连同注释），
 * 只增不改：已有行一律不动。
 *
 * @module runtime/config/backfill
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { isMap, parseDocument } from 'yaml';

/** 追加区块的标题行：让用户一眼看出这些字段是自动加的 */
const SECTION_TITLE = '# ── 以下为升级后新增的默认配置（可修改或删除）──';

/**
 * 找出用户层缺失的顶层键
 *
 * 只比顶层：嵌套对象缺子键靠读盘合并补上，往别人的嵌套结构里插行语法风险太大。
 *
 * @param {string} userText 用户文件原文
 * @param {string} defaultText 默认文件原文
 * @returns {{ missing: string[], appended: string }} `appended` 是可直接追加的文本
 */
export function missingDefaults(userText, defaultText) {
    const userDoc = parseDocument(userText);
    const defaultDoc = parseDocument(defaultText);

    // 解析失败时不动它：读盘那边会报出真正的语法错误
    if (userDoc.errors.length || defaultDoc.errors.length) return { missing: [], appended: '' };

    // 只给「对象」补顶层键：用户写成列表或标量时追加键值会把文件弄坏
    if (userDoc.contents !== null && !isMap(userDoc.contents)) return { missing: [], appended: '' };
    if (!isMap(defaultDoc.contents)) return { missing: [], appended: '' };

    // 纯注释或空文件解析出的 contents 是 null：视为一个键都没写，全部要补
    const existing = new Set(
        (userDoc.contents?.items ?? [])
            .map((item) => (typeof item.key?.value === 'string' ? item.key.value : null))
            .filter((key) => key !== null)
    );

    const missing = [];
    const chunks = [];

    for (const item of defaultDoc.contents.items ?? []) {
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
 * 用节点 range 切片而不重新序列化，注释、缩进、引号风格都与默认文件一致。
 * yaml 的 range 是 `[start, valueEnd, nodeEnd]`，取第三项才包含行尾注释。
 *
 * @param {string} text 默认文件原文
 * @param {any} item 该键的 YAML 节点
 * @returns {string}
 */
function blockOf(text, item) {
    const valueRange = item.value?.range;
    const keyRange = item.key.range;
    const end = valueRange ? (valueRange[2] ?? valueRange[1]) : (keyRange[2] ?? keyRange[1]);
    const comment = commentText(text, keyRange[0], item.key.commentBefore);
    return `${comment}${text.slice(keyRange[0], end)}`.trimEnd();
}

/**
 * 取紧邻键之前的那段注释原文
 *
 * `commentBefore` 会把上方所有注释一起给出，只有最后一次空行之后的那段属于该字段。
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
 * @returns {string[]} 补上的键名（空数组表示无需改动）
 */
export function backfillDefaults(userFile, defaultFile) {
    try {
        const userText = readFileSync(userFile, 'utf8');
        const defaultText = readFileSync(defaultFile, 'utf8');

        const { missing, appended } = missingDefaults(userText, defaultText);
        if (!missing.length) return [];

        // 末尾没换行时先补一个，避免新内容粘在最后一行上
        const separator = userText.length && !userText.endsWith('\n') ? '\n' : '';
        appendFileSync(userFile, `${separator}${appended}`, 'utf8');
        return missing;
    } catch {
        return [];
    }
}
