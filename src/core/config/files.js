import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { ConfigError } from '../../shared/errors.js';

/** 认可的配置文件扩展名 */
const EXTENSIONS = ['.yaml', '.yml'];

/**
 * 把默认配置目录中缺失的文件补到用户配置目录。
 *
 * 只复制不存在的文件，不覆盖用户已有配置；目录会递归创建。
 * @param {string} sourceDir
 * @param {string} targetDir
 * @returns {Promise<void>}
 */
export async function copyMissingConfigFiles(sourceDir, targetDir) {
    const sourceInfo = await stat(sourceDir).catch(() => null);
    if (!sourceInfo?.isDirectory()) {
        throw new ConfigError(`默认配置目录不存在或不是目录: ${sourceDir}`);
    }

    await copyMissingConfigDirectory(sourceDir, targetDir);
}

async function copyMissingConfigDirectory(sourceDir, targetDir) {
    await mkdir(targetDir, { recursive: true });

    for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
        const source = path.join(sourceDir, entry.name);
        const target = path.join(targetDir, entry.name);

        if (entry.isDirectory()) {
            await copyMissingConfigDirectory(source, target);
            continue;
        }
        if (!entry.isFile()) continue;

        try {
            await copyFile(source, target, constants.COPYFILE_EXCL);
        } catch (error) {
            if (error?.code === 'EEXIST') continue;
            throw new ConfigError(`复制默认配置失败: ${source} -> ${target}`, { cause: error });
        }
    }
}

/**
 * 列出目录下的 YAML 文件
 *
 * 不进入子目录、跳过隐藏文件。目录不存在或不是目录时返回空数组。
 * @param {string | null} dir
 * @returns {Promise<Array<{ id: string, file: string }>>} `id` 是去掉扩展名的文件名
 */
async function listYamlFiles(dir) {
    if (!dir) return [];
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) return [];

    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const ext = path.extname(entry.name);
        if (!EXTENSIONS.includes(ext.toLowerCase())) continue;
        files.push({ id: path.basename(entry.name, ext), file: path.join(dir, entry.name) });
    }
    return files;
}

/**
 * 读取 YAML 文件
 *
 * 文件不存在返回空对象，便于「可选目录」的调用方复用。
 * @param {string} file
 * @returns {Promise<any>}
 */
async function readYaml(file) {
    let text;
    try {
        text = await readFile(file, 'utf8');
    } catch (error) {
        if (error && error.code === 'ENOENT') return {};
        throw new ConfigError(`读取配置失败: ${file}`, { cause: error });
    }

    try {
        return parse(text) ?? {};
    } catch (error) {
        throw new ConfigError(`解析 YAML 失败: ${file}`, { cause: error });
    }
}

/**
 * 读取一个模块配置文件
 *
 * 文件缺失时返回 `fallback`（不报错），存在时按 `kind` 校验根节点类型。
 *
 * @param {string | null} dir
 * @param {{ name: string, kind: 'object' | 'array' }} spec
 * @param {any} fallback
 * @returns {Promise<{ value: any, file: string | null, exists: boolean }>}
 */
export async function readModuleFile(dir, spec, fallback) {
    if (!dir) return { value: fallback, file: null, exists: false };

    const file = path.join(dir, `${spec.name}.yaml`);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return { value: fallback, file, exists: false };

    const parsed = await readYaml(file);
    const value = parsed === null || parsed === undefined ? fallback : parsed;

    if (spec.kind === 'array') {
        if (!Array.isArray(value)) throw new ConfigError(`${file} 的根节点必须是列表`);
        return { value, file, exists: true };
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new ConfigError(`${file} 的根节点必须是对象`);
    }
    return { value, file, exists: true };
}

/**
 * 列出配置目录下框架不认识的模块文件
 *
 * 用于提示拼写错误（如 `kernal.yaml`）。
 * @param {string | null} dir
 * @param {string[]} known 已知模块名
 * @returns {Promise<string[]>} 未知的模块名（不含扩展名）
 */
export async function unknownModules(dir, known) {
    const files = await listYamlFiles(dir);
    return files
        .map((item) => item.id)
        .filter((id) => !known.includes(id))
        .sort();
}

/**
 * 扫描一个配置片段目录
 *
 * 约定：**文件名（去扩展名）即条目 ID**（`adapters/` 下就是适配器类型名），
 * 因此不允许同一目录出现 `a.yaml` 与 `a.yml`。
 *
 * @param {string | null} dir
 * @returns {Promise<Array<{ id: string, file: string, value: any }>>}
 */
export async function scanFragmentDir(dir) {
    /** @type {Map<string, { file: string, value: any }>} */
    const found = new Map();

    for (const { id, file } of await listYamlFiles(dir)) {
        if (found.has(id)) {
            throw new ConfigError(`配置文件重复：${found.get(id).file} 与 ${file}（同一 ID 只能有一个文件）`);
        }

        const value = await readYaml(file);
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new ConfigError(`配置片段必须是对象: ${file}`);
        }
        found.set(id, { file, value });
    }

    return [...found.entries()]
        .map(([id, item]) => ({ id, file: item.file, value: item.value }))
        .sort((a, b) => a.id.localeCompare(b.id));
}
