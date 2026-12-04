import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TEMP_DIR } from './paths.js';
import { Session } from '../event/session.js';

/**
 * 更新重启结果播报
 *
 * 重启助手发起重启前写一份记录，新进程启动成功后读出来，**在原处回复**（群里敲的回群里，
 * 私聊敲的回私聊）。没有记录说明本次是普通启动，不播报。
 *
 * 为什么由新进程发：旧进程马上被杀，发不出消息；而助手脱离框架运行，不加载账号体系。
 * 因此记录里带 `notify: { accountId, sessionKey }`，新进程起来后按该账号发。
 *
 * 文件格式是对外契约，写入端在 `scripts/update.js`（那个助手**故意不 import 本模块**，
 * 它脱离主进程运行、不加载框架依赖树，路径与字段都是手写的）。改字段时必须同步改那边。
 *
 * 播报后文件即删除：一次更新只播报一次，进程后续重启不会重复。
 */

/** 记录文件位置（`temp/` 可随时清空，丢了只影响一次的播报） */
export const BOOT_FILE = path.join(TEMP_DIR, 'update-boot.json');

/**
 * 读取更新重启记录
 * @returns {{ restartAt: number, commits?: number, rolledBack?: boolean,
 *   notify?: {accountId: string, sessionKey: string} } | null}
 */
export function readBootRecord() {
    if (!existsSync(BOOT_FILE)) return null;
    try {
        const data = JSON.parse(readFileSync(BOOT_FILE, 'utf8'));
        return typeof data?.restartAt === 'number' ? data : null;
    } catch {
        return null;
    }
}

/** 删除记录（播报后或记录损坏时调用，避免下次普通启动误播） */
export function clearBootRecord() {
    try {
        rmSync(BOOT_FILE, { force: true });
    } catch {
        // 文件被占用时删不掉：下一次启动多播一次，好过让服务起不来
    }
}

/**
 * 写入记录（仅测试用；生产写入端在 `scripts/update.js`，那边手写同名字段）
 * @param {Record<string, any>} payload
 */
export function writeBootRecord(payload) {
    mkdirSync(TEMP_DIR, { recursive: true });
    writeFileSync(BOOT_FILE, JSON.stringify(payload, null, 2));
}

/**
 * 组装播报正文
 *
 * 耗时从助手发起重启算起（含拉起新进程与等待就绪）——那是重启实际花的时间。
 * @param {Object} record - boot 记录
 * @param {number} [now] - 当前时间戳
 * @returns {string}
 */
export function bootMessageOf(record, now = Date.now()) {
    const seconds = Math.max(0, Math.round((now - record.restartAt) / 1000));
    if (record.rolledBack === true) return `⚠️ 新版本未就绪，已回滚到上一版本，本次重启耗时 ${seconds} 秒`;
    if (Number(record.commits) > 0) return `✅ 更新成功，本次重启耗时 ${seconds} 秒`;
    return `✅ 重启完成，本次重启耗时 ${seconds} 秒`;
}

/**
 * 把播报发到记录指定的位置
 *
 * 位置是一个会话键（`group-mock-10001` / `private-mock-20001` / `channel-mock-g1_chan1`），
 * 复用框架的解析器，调用方不必再关心它有几种形态。
 * @param {Object} bot - Bot 门面
 * @param {string} sessionKey - 会话键
 * @param {string} text - 正文
 */
async function sendTo(bot, sessionKey, text) {
    const parsed = Session.parse(sessionKey);
    if (!parsed) throw new Error(`无法解析会话键 ${sessionKey}`);
    if (parsed.scope === 'group') return bot.sendGroup(parsed.id, text);
    if (parsed.scope === 'channel') return bot.sendChannel(parsed.guildId, parsed.id, text);
    return bot.sendPrivate(parsed.id, text);
}

/**
 * 启动后播报：回到触发 `/update` 的那个会话
 *
 * 失败只记日志不抛错——播报是附加信息，不能因为它让刚启动的服务挂掉。
 * @param {Object} deps
 * @param {Object} deps.logger - 日志器
 * @param {(accountId: string) => Promise<Object|null>|Object|null} deps.botOf
 *   按账号 ID 取可发消息的门面；取不到返回 null
 * @returns {Promise<string|null>} 实际发出的正文；未播报时为 null
 */
export async function announceBootResult({ logger, botOf }) {
    const record = readBootRecord();
    if (!record) return null;
    // 读完即删：即便下面发送失败也不再重试，避免每次重启都刷一条
    clearBootRecord();

    const text = bootMessageOf(record);
    const notify = record.notify;
    if (!notify?.accountId || !notify?.sessionKey) {
        // 没有指定位置（旧记录或参数缺失）：只留日志
        logger.info(text);
        return null;
    }

    try {
        const bot = await botOf(notify.accountId);
        if (!bot) {
            logger.warn(`${text}（账号 ${notify.accountId} 不可用，未能告知）`);
            return null;
        }
        await sendTo(bot, notify.sessionKey, text);
        logger.info(`${text}（已告知 ${notify.sessionKey}）`);
        return text;
    } catch (error) {
        logger.warn(`${text}（告知失败: ${error instanceof Error ? error.message : error}）`);
        return null;
    }
}
