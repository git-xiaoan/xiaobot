import path from 'node:path';
import { behind, pull, stash } from '../../shared/git.js';
import { PLUGINS_DIR } from '../../shared/paths.js';
import { logger } from '../../shared/logger/logger.js';

/**
 * 插件更新
 *
 * 与框架更新分开：插件是独立仓库，拉取后蓝绿重载即生效，不必重启也不涉及回滚。
 * 只有自身就是仓库根的插件才能独立更新；属于框架仓库子目录的记为「跳过」。
 * 单个失败不中断其余插件。
 */

/** 属于上层仓库的插件不能独立更新，这个原因归为「跳过」而不是「失败」 */
const NOT_A_REPO = /不是独立的 git 仓库/;

/**
 * 逐个拉取插件
 *
 * `force` 为真时先探测远端：确有提交才把本地改动 stash 备份再拉取，
 * 没更新的插件不会被挪走工作区。
 *
 * @param {Array<{ id: string, dir: string }>} plugins
 * @param {{ timeoutMs?: number, force?: boolean }} [options]
 * @returns {Promise<{ updated: Array<any>, skipped: Array<any>, failed: Array<any> }>}
 */
export async function pullPlugins(plugins, options = {}) {
    const updated = [];
    const skipped = [];
    const failed = [];

    for (const item of plugins) {
        const dir = item.dir ?? path.join(PLUGINS_DIR, item.id);
        logger.info(`正在更新插件 ${item.id}…`);

        let stashed = false;
        if (options.force) {
            // 先问值不值得动用户改动
            const ahead = await behind(dir, options);
            if (!ahead.ok) {
                if (NOT_A_REPO.test(ahead.reason ?? '')) {
                    logger.debug(`插件 ${item.id} 不是独立仓库，随框架更新`);
                    skipped.push({ id: item.id, reason: ahead.reason });
                    continue;
                }
                logger.error(`插件 ${item.id} 更新失败: ${ahead.reason}`);
                failed.push({ id: item.id, reason: ahead.reason, detail: ahead.detail });
                continue;
            }
            if (!ahead.changed) {
                logger.info(`插件 ${item.id} 已是最新（${ahead.branch}）`);
                updated.push({ id: item.id, changed: false, commits: 0, branch: ahead.branch, stashed: false });
                continue;
            }

            const saved = await stash(dir);
            if (!saved.ok) {
                logger.error(`插件 ${item.id} 备份工作区失败: ${saved.reason}`);
                failed.push({ id: item.id, reason: saved.reason, detail: saved.detail });
                continue;
            }
            stashed = saved.created === true;
            if (stashed) {
                logger.info(`插件 ${item.id} 的本地改动已备份到 stash`);
            }
        }

        const result = await pull(dir, options);

        if (!result.ok) {
            // 不是独立仓库属于正常情况，单独归类，不报错
            if (NOT_A_REPO.test(result.reason ?? '')) {
                logger.debug(`插件 ${item.id} 不是独立仓库，随框架更新`);
                skipped.push({ id: item.id, reason: result.reason });
                continue;
            }
            logger.error(`插件 ${item.id} 更新失败: ${result.reason}${result.detail ? `（${result.detail}）` : ''}`);
            failed.push({ id: item.id, reason: result.reason, detail: result.detail, stashed });
            continue;
        }

        if (!result.changed) {
            logger.info(`插件 ${item.id} 已是最新（${result.branch}）`);
            updated.push({ id: item.id, changed: false, commits: 0, branch: result.branch, stashed });
            continue;
        }

        logger.info(`插件 ${item.id} 已更新 ${result.before} → ${result.after}（${result.commits} 个提交）`);
        updated.push({ id: item.id, changed: true, commits: result.commits, branch: result.branch, stashed });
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
        if (!item.changed) {
            // 备份只发生在「确实有提交要拉」时，所以这条永远没有 stash 备注
            lines.push(`○ ${item.id} 已是最新`);
            continue;
        }
        const stashNote = item.stashed ? '，本地改动已备份到 stash' : '';
        lines.push(`● ${item.id} 已更新（${item.commits} 个提交${stashNote}）`);
    }
    for (const item of result.skipped) {
        lines.push(`· ${item.id} 跳过（随框架更新）`);
    }
    for (const item of result.failed) {
        const stashNote = item.stashed ? '，本地改动已备份到 stash' : '';
        lines.push(`✕ ${item.id} 失败：${item.reason}${item.detail ? `（${item.detail}）` : ''}${stashNote}`);
    }
    return lines.join('\n');
}
