import path from 'node:path';
import { pull } from '../../shared/git.js';
import { PLUGINS_DIR } from '../../shared/paths.js';
import { logger } from '../../shared/logger/logger.js';

/**
 * 插件更新
 *
 * 与框架更新（`core/update.js`）分开：插件是独立仓库，拉取后**蓝绿重载**即可生效，
 * 不必重启进程，也不涉及回滚。
 *
 * 只有**自身就是仓库根**的插件才能独立更新；属于框架仓库的子目录（如 `plugins/example`）
 * 记为「跳过」，由框架更新一并处理。单个失败不中断其余插件。
 */

/**
 * 逐个拉取插件
 * @param {Array<{ id: string, dir: string }>} plugins
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ updated: Array<any>, skipped: Array<any>, failed: Array<any> }>}
 */
export async function pullPlugins(plugins, options = {}) {
    const updated = [];
    const skipped = [];
    const failed = [];

    for (const item of plugins) {
        const dir = item.dir ?? path.join(PLUGINS_DIR, item.id);
        logger.info(`正在更新插件 ${item.id}…`);
        const result = await pull(dir, options);

        if (!result.ok) {
            // 不是独立仓库属于正常情况，单独归类，不报错
            if (/不是独立的 git 仓库/.test(result.reason ?? '')) {
                logger.debug(`插件 ${item.id} 不是独立仓库，随框架更新`);
                skipped.push({ id: item.id, reason: result.reason });
                continue;
            }
            logger.error(`插件 ${item.id} 更新失败: ${result.reason}${result.detail ? `（${result.detail}）` : ''}`);
            failed.push({ id: item.id, reason: result.reason, detail: result.detail });
            continue;
        }

        if (!result.changed) {
            logger.info(`插件 ${item.id} 已是最新（${result.branch}）`);
            updated.push({ id: item.id, changed: false, commits: 0, branch: result.branch });
            continue;
        }

        logger.info(`插件 ${item.id} 已更新 ${result.before} → ${result.after}（${result.commits} 个提交）`);
        updated.push({ id: item.id, changed: true, commits: result.commits, branch: result.branch });
    }

    return { updated, skipped, failed };
}

/**
 * 插件更新结果的多行报告
 * @param {{ updated: Array<any>, skipped: Array<any>, failed: Array<any> }} result
 */
export function formatPluginReport(result) {
    const lines = [];
    for (const item of result.updated) {
        lines.push(item.changed ? `● ${item.id} 已更新（${item.commits} 个提交）` : `○ ${item.id} 已是最新`);
    }
    for (const item of result.skipped) {
        lines.push(`· ${item.id} 跳过（随框架更新）`);
    }
    for (const item of result.failed) {
        lines.push(`✕ ${item.id} 失败：${item.reason}${item.detail ? `（${item.detail}）` : ''}`);
    }
    return lines.join('\n');
}
