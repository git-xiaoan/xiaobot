/**
 * 数据名的归一、校验与路径解析
 *
 * 插件传进来的是**相对数据目录的名字**（`accounts`、`messages/10001`），
 * 这里负责把它变成一个不越界的绝对路径。两道关：
 *
 *  1. `normalizePath()` —— 名字本身合法（分段、每段不留尾随点、无 Windows 陷阱）；
 *  2. `resolveRelative()` —— 解析结果确实落在数据目录内（`path.relative` 兜底）。
 *
 * 分成两道是因为职责不同：第一道给出「哪一段有问题」的可读错误，第二道是
 * 不依赖第一道判断的安全闸 —— 万一归一逻辑改坏了，越界仍会被拦下。
 *
 * @module runtime/storage/name
 */

import path from 'node:path';
import { PluginError } from '../../../src/shared/errors.js';

/** Windows 保留设备名：带任意扩展名仍被当成设备，写入不会报错也不会落盘 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * 名字归一与校验
 *
 * 文件与目录共用一套规则，返回**相对数据目录的路径**（`/` 分隔，可多级）：
 *  - `.json` 后缀剥掉：`file('a/b.json')` 与 `dirOf('a/b')` 都归到 `a/b`；
 *  - 每段的首尾空白与尾随点剪掉（Windows 会丢弃尾随的点，不剪就会出现
 *    「写了 `abc.` 却读到 `abc`」）；
 *  - **统一转小写**：Windows / macOS 的文件系统不区分大小写，`file('A')` 与
 *    `file('a')` 是同一份文件；不归一就会出现两个句柄互相覆盖、各读陈旧值。
 *    统一小写后各平台行为一致（Linux 上也不再存在大小写两个文件）。
 *
 * 层级深度**不限制**：该怎么组织是插件自己的事，存储只保证路径落在数据目录内。
 *
 * Windows 上额外拦两种会**静默丢数据**的名字（fs 不报错）：
 *  - 含 `:` 的名字（`a:b.json` 是 NTFS 备用数据流，写进了 `a` 的隐藏流里）；
 *  - `CON` / `NUL` / `COM1` 等保留设备名（带扩展名也仍是设备，写入直接被吞）。
 *
 * 其余非法字符（`?` `*` `<` `>` `|` `"`、过长）不预检 —— 交给 fs 抛 `EINVAL` /
 * `ENAMETOOLONG`，那条路径的错误信息更准确，也省得这里抄一遍各平台的规则。
 *
 * @param {unknown} name 相对路径，如 `accounts`、`messages/10001`
 * @param {string} label 错误信息里的称呼（`文件` / `目录`）
 * @returns {string} 归一后的相对路径（`/` 分隔、全小写）
 */
export function normalizePath(name, label) {
    const raw = String(name ?? '')
        .trim()
        .replace(/\\/g, '/');
    if (!raw) throw new PluginError(`非法的${label}名: ${String(name)}（不能为空）`);
    if (raw.includes('\0')) {
        throw new PluginError(`非法的${label}名: ${raw.replace(/\0/g, '\\0')}（不能含 NUL 字符）`);
    }
    if (raw.startsWith('/')) {
        throw new PluginError(`非法的${label}名: ${raw}（必须相对插件数据目录）`);
    }

    const parts = [];
    for (const segment of raw.replace(/\/+$/, '').split('/')) {
        const seg = segment.trim();
        if (!seg) throw new PluginError(`非法的${label}名: ${raw}（含空路径段）`);
        if (seg === '.' || seg === '..') {
            throw new PluginError(`非法的${label}名: ${raw}（不能指到插件数据目录之外）`);
        }

        const trimmed = seg.replace(/\.json$/i, '').replace(/[.\s]+$/, '');
        if (!trimmed) throw new PluginError(`非法的${label}名: ${raw}（归一后为空）`);

        if (process.platform === 'win32') {
            if (trimmed.includes(':')) {
                throw new PluginError(`非法的${label}名: ${trimmed}（不能含冒号：会被当成 NTFS 数据流）`);
            }
            if (WINDOWS_RESERVED.test(trimmed.split('.')[0])) {
                throw new PluginError(`非法的${label}名: ${trimmed}（Windows 保留设备名，写入会被丢弃）`);
            }
        }
        parts.push(trimmed.toLowerCase());
    }
    return parts.join('/');
}

/**
 * 把相对名字解析成数据目录内的绝对路径
 *
 * 归一之后还要再算一次 `path.relative`：这是**安全边界**。
 * `path.resolve(dir, '../x')` 会被归一化成数据目录**之外**的路径，`fs` 完全不会报错，
 * 数据就写到别的插件或配置目录里去了。
 *
 * @param {string} dir 插件数据目录
 * @param {string} name 相对名字
 * @param {string} label 错误信息里的称呼（`文件` / `目录`）
 * @returns {{ rel: string, target: string }} 归一后的相对路径、绝对路径
 */
export function resolveRelative(dir, name, label) {
    const rel = normalizePath(name, label);
    const target = path.resolve(dir, rel);
    const back = path.relative(dir, target);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) {
        throw new PluginError(`非法的${label}名: ${name}（不能指向插件数据目录之外）`);
    }
    return { rel, target };
}
