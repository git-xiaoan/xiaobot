import { Adapter } from '../../core/adapter/adapter.js';
import { messageOf } from '../../shared/util.js';
import { fail, fromError } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { AdapterError } from '../../shared/errors.js';
import { logger } from '../../shared/logger/logger.js';
import { mapDispatch } from './mapping.js';
import { DEFAULT_API_BASE, DEFAULT_TOKEN_URL, QqGuildRest, SANDBOX_API_BASE } from './rest.js';
import { GatewayTransport } from './transports/gateway.js';
import { ACTION_HANDLERS, rememberChannel } from './actions.js';
import { DEFAULT_INTENTS, QQGUILD_ACTIONS, QQGUILD_SEGMENTS, READY_TIMEOUT } from './constants.js';

// 常量同时也从入口导出，便于测试与外部引用
export { DEFAULT_INTENTS, MESSAGE_CHANNEL_KEY, QQGUILD_ACTIONS, QQGUILD_SEGMENTS, READY_TIMEOUT } from './constants.js';

/**
 * QQ 频道（QQ 开放平台机器人）适配器
 *
 * 使用官方开放平台 API + 网关 WebSocket：
 * - 鉴权：`app_id` + `secret` 换取 access_token
 * - 入站：网关 dispatch → OneBot v12 事件
 * - 出站：v12 动作 → REST 调用
 *
 * 职责边界：本文件只管「凭证、连接、生命周期、事件上抛、动作转发」；
 * 事件翻译在 `mapping.js`，动作实现在 `actions.js`。
 *
 * 不实现 Webhook（Ed25519 签名校验）、session resume 与媒体上传。
 */
export class QqGuildAdapter extends Adapter {
    static type = 'qqguild';
    static label = 'QQ 频道';

    /** @type {QqGuildRest | null} */
    #rest = null;
    /** @type {GatewayTransport | null} */
    #transport = null;
    /** @type {{ platform: string, user_id: string } | null} */
    #self = null;
    /** @type {Map<string, { self: any, online: boolean }>} */
    #accounts = new Map();

    constructor(options) {
        super(options);
        this.setCapabilities({
            actions: QQGUILD_ACTIONS,
            segments: QQGUILD_SEGMENTS,
            detailTypes: ['private', 'channel'],
            multiplex: false,
            transports: ['gateway'],
            features: { 'message.delete': true },
        });
    }

    /** 平台名，默认 qqguild */
    get platform() {
        return String(this.config.platform ?? 'qqguild');
    }

    /** 端点：开放平台 API 基址（sandbox 时是沙箱地址） */
    get endpoint() {
        const sandbox = this.config.sandbox === true;
        return String(this.config.api_base ?? (sandbox ? SANDBOX_API_BASE : DEFAULT_API_BASE));
    }

    /** 网关是否已连通 */
    get connected() {
        return this.#transport?.connected ?? false;
    }

    /** 启动网关并等待 READY；凭证失败时保持离线而不抛错 */
    async start() {
        // 已在运行时保留播报状态：此时没有重新连接，不该把下一条当成首次
        if (this.#transport) return;
        this.resetConnectedAnnounce();

        if (this.transportKind !== 'gateway') {
            logger.error(`qqguild 不支持的 transport: ${this.transportKind}，适配器将保持离线`);
            return;
        }

        const appId = String(this.config.app_id ?? '');
        const secret = String(this.config.secret ?? '');
        if (!appId || !secret) {
            logger.error('qqguild 缺少 app_id 或 secret，适配器将保持离线');
            return;
        }

        const rest = this.#createRest(appId, secret);
        this.#rest = rest;

        try {
            await rest.ensureToken();
        } catch (error) {
            logger.error(`qqguild 获取凭证失败，将以离线状态继续: ${messageOf(error)}`);
            return;
        }

        const transport = new GatewayTransport({
            gatewayUrl: this.config.gateway_url ? String(this.config.gateway_url) : '',
            rest,
            intents: this.#intents(),
            reconnect: this.#reconnectOptions(),
            onReady: (d) => this.#onReady(d),
            onDispatch: (payload) => this.#onDispatch(payload),
            onOpen: () => this.reportConnected(),
            onClose: () => this.reportDisconnected(),
        });
        this.#transport = transport;

        try {
            await transport.start();
        } catch (error) {
            // 连接失败时传输层会自行重连，这里只记录日志
            logger.error(`qqguild 网关连接失败: ${messageOf(error)}`);
        }

        if (transport.connected) {
            await transport.waitReady(READY_TIMEOUT).catch((error) => {
                logger.warn(`qqguild 未在 ${READY_TIMEOUT}ms 内收到 READY: ${messageOf(error)}`);
            });
        }
    }

    /** 停止网关、心跳与重连，可重复调用 */
    async stop() {
        const transport = this.#transport;
        this.#transport = null;
        this.#rest = null;
        this.#self = null;
        this.#accounts.clear();
        if (!transport) return;
        try {
            await transport.stop();
        } catch (error) {
            logger.warn(`qqguild 停止失败: ${messageOf(error)}`);
        }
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
            return fail(RetCode.UNSUPPORTED_ACTION, `qqguild 未声明动作 ${action}`);
        }
        // 判据与其它适配器一致：传输层没有就算未启动。
        // `#rest` 只表示拿到了应用凭证（`stop()` 时清空），网关断了它依然在，不能当启动标志。
        if (!this.#transport) {
            return fail(RetCode.NETWORK_ERROR, 'qqguild 适配器尚未启动');
        }

        const handler = ACTION_HANDLERS[action];
        if (!handler) return fail(RetCode.UNSUPPORTED_ACTION, `qqguild 未实现动作 ${action}`);

        try {
            return await handler(this.#actionContext(), params);
        } catch (error) {
            // QqGuildRest 失败时抛异常，统一映射为 v12 响应
            return fromError(error);
        }
    }

    /** 动作出站所需的依赖 */
    #actionContext() {
        return { rest: this.#rest, storage: this.context?.storage };
    }

    // ── 内部：配置 ──────────────────────────────────────────

    #createRest(appId, secret) {
        const sandbox = this.config.sandbox === true;
        const apiBase = String(this.config.api_base ?? (sandbox ? SANDBOX_API_BASE : DEFAULT_API_BASE));
        const timeout = Number(this.config.request_timeout ?? 30_000);
        return new QqGuildRest({
            appId,
            secret,
            tokenUrl: String(this.config.token_url ?? DEFAULT_TOKEN_URL),
            apiBase,
            timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
        });
    }

    #intents() {
        const intents = this.config.intents;
        return Number.isInteger(intents) ? intents : DEFAULT_INTENTS;
    }

    #reconnectOptions() {
        const reconnect = this.config.reconnect ?? {};
        return {
            enabled: reconnect.enabled !== false,
            interval: Number(reconnect.interval ?? 5000),
        };
    }

    // ── 内部：入站 ──────────────────────────────────────────

    #onReady(d) {
        const userId = d?.user?.id;
        if (!userId) {
            logger.warn('QQ 频道 READY 未携带机器人 ID');
            return;
        }

        const self = { platform: this.platform, user_id: String(userId) };
        this.#self = self;
        this.#accounts.set(`${self.platform}:${self.user_id}`, { self, online: true });
        this.context?.discoverAccount?.(self);
        this.context?.reportStatus?.(self, 'online', 'READY');
        logger.info(`QQ 频道机器人已就绪: ${self.platform}:${self.user_id}`);
    }

    async #onDispatch(payload) {
        try {
            const event = mapDispatch(payload, { self: this.#self ?? undefined });
            if (!event) return;

            // 缓存消息所属频道，供 delete_message 在缺少 channel_id 时回查
            const channelId = event.channel_id ?? event['qqguild.channel_id'];
            if (event.message_id && channelId) {
                rememberChannel(this.#actionContext(), event.message_id, channelId);
            }

            await this.emit(event);
        } catch (error) {
            logger.warn(`QQ 频道事件分发失败: ${messageOf(error)}`);
        }
    }
}

/** 适配器工厂 */
export function createQqGuildAdapter(options) {
    if (!options?.config) throw new AdapterError('qqguild 适配器需要配置', { retcode: RetCode.BAD_PARAM });
    return new QqGuildAdapter(options);
}
