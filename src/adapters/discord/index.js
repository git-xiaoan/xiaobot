import { Adapter } from '../../core/adapter/adapter.js';
import { AdapterError } from '../../shared/errors.js';
import { fail } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { DEFAULT_API_BASE, DiscordRest } from './rest.js';
import { mapDiscordEvent } from './mapping.js';
import { DEFAULT_GATEWAY_URL, DEFAULT_READY_TIMEOUT, DiscordGatewayTransport } from './transports/gateway.js';
import { logger } from '../../shared/logger/logger.js';
import { messageOf } from '../../shared/util.js';
import { ACTION_HANDLERS, rememberMessage } from './actions.js';
import { DEFAULT_INTENTS, DISCORD_ACTIONS, DISCORD_SEGMENTS } from './constants.js';

/**
 * Discord 适配器
 *
 * 传输：`gateway`（默认，也是当前唯一实现）——作为客户端连接 Discord Gateway v10 接收实时事件。
 *
 * 身份模型：
 * - Discord 的 guild → OneBot v12 的 group（group_id 即 guild_id）
 * - Discord 的 channel → OneBot v12 的 channel（channel_id 即 Discord channel id）
 * - Discord 的 DM → OneBot v12 的 private（user_id 即对方 user id）
 *
 * 职责边界：本文件只管「连接、生命周期、事件上抛、动作转发」；
 * 事件翻译在 `mapping.js`，动作实现在 `actions.js`。
 */
export class DiscordAdapter extends Adapter {
    static type = 'discord';
    static label = 'Discord';

    /** @type {DiscordGatewayTransport | null} */
    #transport = null;
    /** 是否已启动 */
    #started = false;
    /** @type {Map<string, { self: any, online: boolean }>} */
    #accounts = new Map();

    constructor(options) {
        super(options);

        this.setCapabilities({
            actions: DISCORD_ACTIONS,
            segments: DISCORD_SEGMENTS,
            detailTypes: ['private', 'channel'],
            multiplex: false,
            transports: ['gateway'],
            features: { 'message.delete': true, 'message.media_url': true },
        });

        this.rest = new DiscordRest({
            apiBase: this.config.api_base || DEFAULT_API_BASE,
            token: this.config.token ?? '',
            timeout: positiveNumber(this.config.request_timeout, 30_000),
        });
    }

    /** 平台名 */
    get platform() {
        return String(this.config.platform || 'discord');
    }

    /** 端点：网关地址（未配置时是官方 API 基址） */
    get endpoint() {
        return this.config.gateway_url || this.config.api_base || DEFAULT_API_BASE;
    }

    /** 校验配置（不做任何网络连接） */
    async init() {
        if (this.transportKind !== 'gateway') {
            throw new AdapterError(`Discord 不支持的 transport: ${this.transportKind}`, {
                retcode: RetCode.BAD_PARAM,
            });
        }
        if (!this.config.token) {
            throw new AdapterError('Discord gateway 模式需要 token', { retcode: RetCode.BAD_PARAM });
        }
    }

    async start() {
        this.resetConnectedAnnounce();
        const transport = this.#createTransport();
        this.#transport = transport;

        try {
            await transport.start({
                onEvent: (packet) => this.#onPacket(packet),
                onReady: (info) => this.#onReady(info),
                onOpen: () => this.reportConnected(),
                onClose: () => this.reportDisconnected(),
            });
        } catch (error) {
            // 连接失败时传输层会自行重连，这里只记日志，不中断启动
            logger.error(`discord 连接失败，将在后台重连: ${messageOf(error)}`);
        }

        this.#started = true;
        // READY 超时只告警，避免 Discord 侧抖动阻塞整个框架启动；
        // 未连通时不等 READY，交由后台重连
        if (transport.connected) {
            await transport.waitReady(positiveNumber(this.config.ready_timeout, DEFAULT_READY_TIMEOUT));
        }
        logger.debug(`discord transport=${this.transportKind}`);
    }

    /** 网关是否已连通 */
    get connected() {
        return this.#transport?.connected ?? false;
    }

    async stop() {
        this.#started = false;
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
            return fail(RetCode.UNSUPPORTED_ACTION, `discord 未声明动作 ${action}`);
        }
        if (!this.#started) {
            return fail(RetCode.NETWORK_ERROR, 'discord 适配器尚未启动');
        }

        const handler = ACTION_HANDLERS[action];
        if (!handler) return fail(RetCode.UNSUPPORTED_ACTION, `discord 未实现动作 ${action}`);

        try {
            return await handler(this.#actionContext(), params);
        } catch (error) {
            const retcode = Number.isInteger(error?.retcode) ? error.retcode : RetCode.INTERNAL_HANDLER_ERROR;
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`Discord 动作 ${action} 失败: ${message}`);
            return fail(retcode, message);
        }
    }

    /** 动作出站所需的依赖（依赖注入，让 actions.js 保持纯函数） */
    #actionContext() {
        return { rest: this.rest, storage: this.context?.storage };
    }

    /** 创建传输实例 */
    #createTransport() {
        return new DiscordGatewayTransport({
            url: this.config.gateway_url || DEFAULT_GATEWAY_URL,
            token: this.config.token,
            intents: this.#intents(),
            reconnect: this.#reconnectOptions(),
        });
    }

    /** intents 配置兜底 */
    #intents() {
        const intents = this.config.intents;
        return Number.isInteger(intents) ? intents : DEFAULT_INTENTS;
    }

    /** reconnect 配置归一化（固定间隔重连） */
    #reconnectOptions() {
        const reconnect = this.config.reconnect ?? {};
        return {
            enabled: reconnect.enabled !== false,
            interval: positiveNumber(reconnect.interval, 5000),
        };
    }

    /** 自身 user_id：由 Gateway READY 提供 */
    #selfId() {
        return this.#transport?.selfId ?? '';
    }

    /** READY 后登记账号 */
    #onReady(info) {
        const self = { platform: this.platform, user_id: String(info.user_id) };
        const key = `${self.platform}:${self.user_id}`;

        if (!this.#accounts.has(key)) {
            this.#accounts.set(key, { self, online: true });
            this.context.discoverAccount?.(self);
        } else {
            this.#accounts.get(key).online = true;
        }
        this.context.reportStatus?.(self, 'online', 'discord ready');
    }

    /**
     * Gateway 原始事件 → v12 事件
     * @param {{ t: string, d: any }} packet
     */
    async #onPacket(packet) {
        try {
            const selfId = this.#selfId();
            if (!selfId) {
                logger.warn('Discord 事件缺少自身身份（尚未收到 READY），已忽略');
                return;
            }

            const event = mapDiscordEvent(packet, { platform: this.platform, selfId });
            if (!event) return;

            if (event.type === 'message') {
                const channelId = event.channel_id ?? event['discord.channel_id'];
                rememberMessage(this.#actionContext(), event.message_id, channelId);
            }

            await this.emit(event);
        } catch (error) {
            logger.warn(`Discord 事件分发失败: ${error instanceof Error ? error.message : error}`);
        }
    }
}

/** 数值配置兜底 */
function positiveNumber(value, fallback) {
    const number = Number(value ?? fallback);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

/** 适配器工厂 */
export function createDiscordAdapter(options) {
    return new DiscordAdapter(options);
}
