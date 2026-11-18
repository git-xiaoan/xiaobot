import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ShotiumError } from './errors.js';

/**
 * 模板引擎
 *
 * 支持 art-template 的常用子集：
 *
 * ```html
 * {{ expr }}            输出（HTML 转义）
 * {{@ expr }}           输出（不转义）
 * {{if expr}}…{{else if expr}}…{{else}}…{{/if}}
 * {{each list item}}…{{/each}}
 * {{each list item index}}…{{/each}}
 * ```
 *
 * 实现方式是把模板编译成 JS 函数体，用 `with(data)` 提供作用域，
 * 因此数据里的函数（如 `fmt`）可以直接调用。模板属于可信代码，不做沙箱。
 */

/** HTML 转义 */
const ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPE_MAP[char]);
}

/** 编译缓存：键为文件绝对路径，值为 `{ mtimeMs, render }` */
const fileCache = new Map();

/**
 * 把模板源码编译成 `(data) => html`
 * @param {string} source
 * @param {{ name?: string }} [options] 仅用于报错定位
 * @returns {(data: Record<string, any>) => string}
 */
export function compile(source, options = {}) {
    const name = options.name ?? 'template';
    const code = generate(source, name);

    let fn;
    try {
        // new Function 的函数体是非严格模式，`with` 才能使用
        fn = new Function('__data', '__esc', '__raw', code);
    } catch (error) {
        throw new ShotiumError(`模板编译失败（${name}）: ${error.message}`, { cause: error });
    }

    return (data = {}) => {
        try {
            return fn(data, escapeHtml, (value) => String(value ?? ''));
        } catch (error) {
            throw new ShotiumError(`模板渲染失败（${name}）: ${error.message}`, { cause: error });
        }
    };
}

/**
 * 渲染模板字符串
 * @param {string} source
 * @param {Record<string, any>} [data]
 * @param {{ name?: string }} [options]
 */
export function render(source, data = {}, options = {}) {
    return compile(source, options)(data);
}

/**
 * 读取模板并渲染
 *
 * `name` 是相对模板根的路径，可省略扩展名：`html/help` 与 `html/help.html` 等价。
 * `roots` 是模板根目录列表，按顺序查找（调用方可传多个候选目录）。
 *
 * @param {string[]} roots
 * @param {string} name
 * @param {Record<string, any>} [data]
 * @returns {Promise<{ html: string, file: string }>}
 */
export async function renderFile(roots, name, data = {}) {
    const file = await resolveTemplate(roots, name);
    const cached = await readCached(file);
    return { html: cached.render(data), file };
}

/** 在候选目录里找到模板文件 */
export async function resolveTemplate(roots, name) {
    const clean = String(name ?? '').replace(/^[/\\]+/, '');
    if (!clean) throw new ShotiumError('模板名不能为空');

    const candidates = path.extname(clean) ? [clean] : [clean, `${clean}.html`];
    for (const root of roots) {
        for (const candidate of candidates) {
            const file = path.join(root, candidate);
            if (!isInside(root, file)) continue; // 防止 ../../ 越界
            const info = await stat(file).catch(() => null);
            if (info?.isFile()) return file;
        }
    }
    throw new ShotiumError(`找不到模板 ${name}（已查找: ${roots.join(', ')}）`);
}

/** 读文件 + 按 mtime 缓存编译结果 */
async function readCached(file) {
    const info = await stat(file);
    const cached = fileCache.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached;

    const source = await readFile(file, 'utf8');
    const entry = { mtimeMs: info.mtimeMs, render: compile(source, { name: file }) };
    fileCache.set(file, entry);
    return entry;
}

/** 清空编译缓存（模板热更新或测试用） */
export function clearTemplateCache() {
    fileCache.clear();
}

// ── 代码生成 ────────────────────────────────────────────────

const TOKEN_PATTERN = /\{\{([\s\S]*?)\}\}/g;

/**
 * 模板 → 函数体
 *
 * 输出形如：
 *
 * ```js
 * let __out = "";
 * __out += "<div>";
 * __out += __esc(__data.title);
 * with (__data) { ... }
 * ```
 *
 * `each` 用 IIFE 包住，嵌套时变量自然遮蔽，不必自己维护作用域栈。
 */
function generate(source, name) {
    let code = 'let __out = "";\n';
    let lastIndex = 0;
    let match;
    let depth = 0;

    TOKEN_PATTERN.lastIndex = 0;
    while ((match = TOKEN_PATTERN.exec(source))) {
        const literal = source.slice(lastIndex, match.index);
        if (literal) code += `__out += ${JSON.stringify(literal)};\n`;
        lastIndex = match.index + match[0].length;

        const token = match[1].trim();
        if (!token || token.startsWith('//')) continue;

        if (token.startsWith('each ')) {
            depth += 1;
            code += eachOpen(token.slice(5), depth, name);
            continue;
        }
        if (token === '/each') {
            code += '} } })();\n';
            depth = Math.max(0, depth - 1);
            continue;
        }
        if (token.startsWith('if ')) {
            code += `if (${token.slice(3)}) {\n`;
            continue;
        }
        if (token.startsWith('else if ')) {
            code += `} else if (${token.slice(8)}) {\n`;
            continue;
        }
        if (token === 'else') {
            code += '} else {\n';
            continue;
        }
        if (token === '/if') {
            code += '}\n';
            continue;
        }
        if (token.startsWith('@')) {
            code += `__out += __raw(${token.slice(1)});\n`;
            continue;
        }
        if (token.startsWith('#')) {
            // art-template 的 `{{#value}}` 等价于原样输出
            code += `__out += __raw(${token.slice(1)});\n`;
            continue;
        }
        if (token.startsWith('set ')) {
            const [variable, ...rest] = token.slice(4).split('=');
            code += `var ${variable.trim()} = ${rest.join('=').trim()};\n`;
            continue;
        }

        code += `__out += __esc(${token});\n`;
    }

    const tail = source.slice(lastIndex);
    if (tail) code += `__out += ${JSON.stringify(tail)};\n`;
    code += 'return __out;\n';

    if (depth !== 0) {
        throw new ShotiumError(`模板 ${name} 的 {{each}} 没有闭合`);
    }
    if (!isBalanced(source)) {
        throw new ShotiumError(`模板 ${name} 的 {{if}} 没有闭合`);
    }

    // 变量查找全部落在 data 上：模板只认传进来的数据，不认宿主作用域
    const inWith = code.replace(/^let __out = "";\n/, '');
    return `let __out = "";\nwith (__data) {\n${inWith}}\n`;
}

/** `each <list> <value> [index]` */
function eachOpen(rest, depth, name) {
    const parts = rest.trim().split(/\s+/);
    const [listExpr, valueName = '$value', indexName = '$index'] = parts;
    if (!listExpr) throw new ShotiumError(`模板 ${name} 的 {{each}} 缺少列表表达式`);
    if (!/^[A-Za-z_$][\w$]*$/.test(valueName) || !/^[A-Za-z_$][\w$]*$/.test(indexName)) {
        throw new ShotiumError(`模板 ${name} 的 {{each}} 变量名不合法: ${rest}`);
    }

    const listVar = `__list${depth}`;
    const indexVar = `__i${depth}`;
    return (
        `;(function(){\n` +
        // 用 try 包住列表表达式：模板里常写 `{{each maybeMissing it}}`，
        // 变量不存在时应视为空列表，而不是让整张图渲染失败
        `let ${listVar};\n` +
        `try { ${listVar} = (${listExpr}) || []; } catch (e) { ${listVar} = []; }\n` +
        `if (${listVar} && typeof ${listVar}.length === 'number') {\n` +
        `for (let ${indexVar} = 0; ${indexVar} < ${listVar}.length; ${indexVar}++) {\n` +
        `const ${valueName} = ${listVar}[${indexVar}];\n` +
        `const ${indexName} = ${indexVar};\n`
    );
}

/** 粗略检查 if/…/if 是否配对（each 用深度计数，if 用栈） */
function isBalanced(source) {
    const stack = [];
    TOKEN_PATTERN.lastIndex = 0;
    let match;
    while ((match = TOKEN_PATTERN.exec(source))) {
        const token = match[1].trim();
        if (token.startsWith('if ')) stack.push('if');
        else if (token === '/if') {
            if (stack.pop() !== 'if') return false;
        }
    }
    return stack.length === 0;
}

function isInside(root, file) {
    const rel = path.relative(path.resolve(root), path.resolve(file));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
