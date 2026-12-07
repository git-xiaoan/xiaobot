import { Adapter } from '../../core/adapter/adapter.js';
import { fail } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { TelegramRest, DEFAULT_API_BASE } from './rest.js';
import { PollingTransport } from './transports/polling.js';
import { WebhookTransport } from './transports/webhook.js';
import { toId, toV12Event } from './mapping.js';
import { ACTION_HANDLERS, rememberChat } from './actions.js';
import { TELEGRAM_ACTIONS, TELEGRAM_SEGMENTS } from './constants.js';
import { logger } from '../../shared/logger/logger.js';

/**
 * Telegram 适配器
 *
 * 传输：
 * - `polling`（默认）：长轮询 getUpdates
 * - `webhook`：本地 HTTP 服务接收 Telegram 推送
 *
 * 职责边界：本文件只管「连接、生命周期、事件上抛、动作转发」；
 * 事件翻译在 `mapping.js`，动作实现在 `actions.js`。
 */
export class TelegramAdapter extends Adapter {
    static type = 'telegram';
    static label = 'Telegram';

    #rest;
    #transport = null;
    #self = null;
    /** @type {Map<string, { self: any, online: boolean }>} */
    #accounts = new Map();

    constructor(options) {
        super(options);
        this.setCapabilities({
            actions: TELEGRAM_ACTIONS,
            segments: TELEGRAM_SEGMENTS,
            detailTypes: ['private', 'group', 'channel'],
            multiplex: false,
            // polling 在前：没配置 transport 时就用它
            transports: ['polling', 'webhook'],
            features: { 'message.delete': true },
        });

        this.#rest = new TelegramRest({
            apiBase: this.config.api_base ?? DEFAULT_API_BASE,
            token: this.config.token ?? '',
            timeout: this.config.request_timeout ?? 30_000,
        });
    }

    /** 平台名 */
    get platform() {
        return this.config.platform ?? 'telegram';
    }

    /** Webhook 实际监听端口 */
    get listeningPort() {
        return this.#transport?.actualPort ?? null;
    }

    /** 端点：webhook 报监听地址，polling 报 API 基址 */
    get endpoint() {
        if (this.transportKind === 'webhook') {
            const webhook = this.config.webhook ?? {};
            const port = this.listeningPort ?? webhook.port ?? '';
            return `${webhook.host ?? '0.0.0.0'}:${port}${webhook.path ?? ''}`;
        }
        return this.config.api_base ?? DEFAULT_API_BASE;
    }

    async start() {
        this.#transport = this.#createTransport();
        await this.#transport.start({ onUpdate: (update) => this.#onUpdate(update) });
        // polling 的连接日志由轮询循环自行报（首次成功才说明真连上了）；webhook 监听成功即就绪
        if (this.transportKind !== 'polling') this.reportReady();
        logger.debug(`telegram transport=${this.transportKind}`);

        // 自身账号发现失败不阻塞启动：可能是 token 未生效或网络不通
        void this.#discoverSelf();
    }

    async stop() {
        const transport = this.#transport;
        this.#transport = null;
        this.#accounts.clear();
        if (transport) await transport.stop();
    }

    /** 已发现的账号 */
    async listAccounts() {
        return [...this.#accounts.values()].map((account) => ({ self: { ...account.self }, online: account.online }));
    }

    /**
     * 执行动作：查表转发到 `actions.js`
     * @param {{ action: string, params?: Record<string, any>, self?: any }} request
     */
    async callAction({ action, params = {} }) {
        if (!this.capabilities.supportsAction(action)) {
            return fail(RetCode.UNSUPPORTED_ACTION, `telegram 未声明动作 ${action}`);
        }

        const handler = ACTION_HANDLERS[action];
        if (!handler) return fail(RetCode.UNSUPPORTED_ACTION, `telegram 未实现动作 ${action}`);

        try {
            return await handler(this.#actionContext(), params);
        } catch (error) {
            const retcode = Number.isInteger(error?.retcode) ? error.retcode : RetCode.INTERNAL_HANDLER_ERROR;
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`telegram 动作 ${action} 失败：${message}`);
            return fail(retcode, message);
        }
    }

    /** 动作出站所需的依赖 */
    #actionContext() {
        return { rest: this.#rest, storage: this.context?.storage };
    }

    /**
     * 取媒体字节
     *
     * Telegram 的 `file_id` 是平台编号，必须先 `getFile` 换回临时路径，
     * 再用 `fileUrl` 拼出真实下载地址。单文件上限取自 `kernel.yaml` 的 `cache` 段。
     * @param {any} segment
     * @returns {Promise<Buffer | null>}
     */
    async downloadMedia(segment) {
        const data = segment?.data ?? {};
        const fileId = data.file_id;
        if (typeof fileId !== 'string' || !fileId) return null;

        // 内嵌媒体与直链由基类处理（Telegram 也可能发 URL 段）
        const handled = await super.downloadMedia(segment);
        if (handled) return handled;

        if (!this.#rest.hasToken) {
            logger.debug('telegram 未配置 token，无法下载媒体');
            return null;
        }

        const got = await this.#rest.call('getFile', { file_id: fileId });
        if (!got.ok) {
            logger.debug(`telegram getFile 失败：${got.message}`);
            return null;
        }
        const filePath = got.data?.file_path;
        if (typeof filePath !== 'string' || !filePath) return null;

        const response = await fetch(this.#rest.fileUrl(filePath));
        if (!response.ok) {
            logger.debug(`telegram 下载失败 ${response.status}`);
            return null;
        }
        const maxBytes = (this.mediaConfig.maxFileMb ?? 64) * 1024 * 1024;
        const length = Number(response.headers.get('content-length') ?? 0);
        if (maxBytes && length > maxBytes) {
            logger.debug(`telegram 媒体体积超限（${length} 字节），未下载`);
            return null;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length) return null;
        if (maxBytes && buffer.length > maxBytes) return null;
        return buffer;
    }

    // ── 传输 ──────────────────────────────────────────────

    #createTransport() {
        const config = this.config;

        if (this.transportKind === 'webhook') {
            const webhook = config.webhook ?? {};
            return new WebhookTransport({
                host: webhook.host,
                port: webhook.port,
                path: webhook.path,
                secretToken: webhook.secret_token,
            });
        }

        if (this.transportKind !== 'polling') {
            throw new Error(`telegram 不支持的 transport: ${this.transportKind}`);
        }

        const polling = config.polling ?? {};
        return new PollingTransport({
            rest: this.#rest,
            name: this.id,
            timeout: polling.timeout,
            limit: polling.limit,
            interval: polling.interval,
        });
    }

    /** 通过 getMe 发现自身账号 */
    async #discoverSelf() {
        const result = await this.#rest.call('getMe', {});
        if (!result.ok) {
            logger.debug(`getMe 失败：${result.message}`);
            return;
        }

        const self = { platform: this.platform, user_id: toId(result.data?.id) };
        this.#self = self;
        this.#accounts.set(`${self.platform}:${self.user_id}`, { self, online: true });
        this.context?.discoverAccount?.(self);
    }

    // ── 入站 ──────────────────────────────────────────────

    async #onUpdate(update) {
        try {
            if (!this.#self) {
                // 尚未完成自身发现，用事件里的 chat 反推一个占位身份不合语义，
                // 因此这里只触发一次发现，等 getMe 完成后的事件再带 self。
                void this.#discoverSelf();
            }

            const event = toV12Event(update, { platform: this.platform });
            if (!event) return;

            event.self = this.#self ?? { platform: this.platform, user_id: '' };
            if (!event.self.user_id) return;

            const chatId = chatIdOf(event);
            if (event.type === 'message' && chatId) {
                rememberChat(this.#actionContext(), event.message_id, chatId);
            }

            await this.emit(event);
        } catch (error) {
            logger.warn(`事件分发失败：${error instanceof Error ? error.message : error}`);
        }
    }
}

/** 从事件里取出会话 ID（用于缓存撤回所需的 chat_id） */
function chatIdOf(event) {
    if (event.detail_type === 'group') return event.group_id;
    if (event.detail_type === 'channel') return event.channel_id;
    return event.user_id;
}

/** 适配器工厂 */
export function createTelegramAdapter(options) {
    return new TelegramAdapter(options);
}
