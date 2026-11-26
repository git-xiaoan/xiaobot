import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TEMP_DIR } from './paths.js';

/**
 * 启动就绪标记
 *
 * 框架在 `app.start()` 成功后写一个文件，更新助手靠它判断「新进程真的起来了」，
 * 而不是只看进程还活着 —— 配置读失败会退化成默认值，进程活着但行为不对。
 *
 * 文件格式是对外契约（`{ at, pid, ... }`）：写入在这里，读取在 `scripts/update.js`。
 * 那个助手**故意不 import 本模块**—— 它脱离主进程运行，不加载框架依赖树。
 * 改字段时必须同步改两处。
 */

/** 标记文件位置（`temp/` 可随时清空，丢了只影响一次的启动判定） */
export const READY_FILE = path.join(TEMP_DIR, 'ready');

/**
 * 写入就绪标记
 * @param {Record<string, any>} [extra] 附加信息（如版本号），便于排查
 */
export function markReady(extra = {}) {
    mkdirSync(TEMP_DIR, { recursive: true });
    const payload = { at: Date.now(), pid: process.pid, ...extra };
    writeFileSync(READY_FILE, JSON.stringify(payload));
}

/**
 * 读就绪标记
 *
 * 生产代码里没有调用者：更新助手在 `scripts/update.js` 里手写读取。
 * 保留它是为了让「标记格式」有一份可执行的定义（测试也用它往返验证）。
 * @returns {{ at: number, pid: number, [key: string]: any } | null} 不存在或损坏返回 null
 */
export function readReady() {
    if (!existsSync(READY_FILE)) return null;
    try {
        const data = JSON.parse(readFileSync(READY_FILE, 'utf8'));
        return typeof data?.at === 'number' ? data : null;
    } catch {
        return null;
    }
}

/** 删除就绪标记（启动失败时用，避免下一次误判「已就绪」） */
export function clearReady() {
    rmSync(READY_FILE, { force: true });
}
