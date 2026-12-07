import { Adapter } from '../../core/adapter/adapter.js';
import { Transport } from '../../core/adapter/transport.js';
import { AdapterError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { IMPL, ONEBOT_VERSION } from '../../shared/version.js';
import { WsClient } from '../shared/ws-client.js';
import { WsServerTransport } from './transports/ws-server.js';
import { HttpTransport } from '../shared/http-transport.js';
import { WebhookTransport } from './transports/webhook.js';
import { normalizeEvent, normalizeResponse, parseStatusUpdate, STANDARD_ACTIONS } from './normalize.js';
import { logger } from '../../shared/logger/logger.js';
import { messageOf } from '../../shared/util.js';

/**
 * OneBot v12 适配器
 *
 * 语义与内核同构，翻译层基本是恒等映射，工作量集中在传输与鉴权：
 * - `ws-client`：连接实现端的正向 WS
 * - `ws-server`：实现端以反向 WS 连入
 * - `http`：调用实现端 HTTP 接口并轮询事件
 * - `webhook`：实现端以 HTTP 推送事件
 */ export class OneBot12Adapter extends Adapter {
    static type = 'onebot12';
    static label = 'OneBot v12';

    /** @type {any} */
    #transport = null;
    /** @type {Map<string, { self: any, online: boolean, info: any }>} */
    #accounts = new Map();
    #discovering = false;
    /** platform 不一致只告警一次，避免每条事件刷屏 */
    #platformWarned = false;

    constructor(options) {
        super(options);
        const extraActions = options.config?.actions ?? [];
        this.setCapabilities({
            actions: [...STANDARD_ACTIONS, ...extraActions],
            segments: ['*'],
            detailTypes: ['private', 'group', 'channel'],
            multiplex: true,
            transports: [Transport.WS_CLIENT, Transport.WS_SERVER, Transport.HTTP, Transport.WEBHOOK],
            features: { ...(options.config?.features ?? {}) },
        });
    }

    /** 服务端传输的实际监听端口（ws-server / webhook） */
    get listeningPort() {
        return this.#transport?.actualPort ?? null;
    }

    /** 端点：服务端传输报实际监听地址，客户端传输报目标地址 */
    get endpoint() {
        const config = this.config ?? {};
        if (this.transportKind === Transport.WS_SERVER || this.transportKind === Transport.WEBHOOK) {
            const port = this.listeningPort ?? config.port ?? '';
            const path = typeof config.path === 'string' ? config.path : '';
            return `${config.host ?? '0.0.0.0'}:${port}${path}`;
        }
        return typeof config.url === 'string' ? config.url : '';
    }

    /**
     * 传输层是否已连通
     *
     * 只有 ws-client 是「一条连接 = 全部账号」，断开即全部掉线；
     * ws-server / webhook 是多对多、HTTP 无长连接，均视为连通。
     */
    get connected() {
        if (this.transportKind !== Transport.WS_CLIENT) return true;
        return this.#transport?.connected ?? false;
    }

    async start() {
        const transport = this.#createTransport();
        // 先保存引用：ws-client 首次连接失败时传输层会自行重连
        this.#transport = transport;
        // 只有 ws-client 是「一条连接 = 全部账号」：断开就是全掉线。
        // ws-server / webhook 是多对多（别的客户端可能还连着），http 无长连接，
        // 这三者都不适合在这里批量置离线。
        const monitor = this.transportKind === Transport.WS_CLIENT;
        try {
            await transport.start({
                onEvent: (event) => this.#onEvent(event),
                ...(monitor
                    ? {
                          onOpen: () => {
                              this.reportConnected();
                              // 首次连接失败时这里是唯一一次身份发现机会，必须重试
                              void this.#discoverSelf();
                          },
                          onClose: () => this.reportDisconnected(),
                      }
                    : {}),
            });
        } catch (error) {
            // 仅 ws-client 会在后台自动重连；服务端 / HTTP 启动失败是配置或端口问题，照常抛出
            if (!monitor) throw error;
            // 失败原因与后续重连由传输层逐次打印，这里只留排查细节
            logger.debug(`onebot12 首次连接未成功: ${messageOf(error)}`);
        }
        if (!monitor) {
            // 服务端监听 / HTTP 没有 onOpen，启动成功即就绪
            this.reportReady();
            // 主动发现账号；失败不影响启动（多账号共享连接时可能返回 10101）
            void this.#discoverSelf();
        }
        logger.debug(`onebot12 transport=${this.transportKind}`);
    }

    async stop() {
        const transport = this.#transport;
        this.#transport = null;
        this.#accounts.clear();
        if (transport) await transport.stop();
    }

    /** 已发现账号 */
    async listAccounts() {
        return [...this.#accounts.values()].map((account) => ({ self: { ...account.self }, online: account.online }));
    }

    /**
     * 转发动作
     * @param {{ action: string, params: Record<string, any>, self: any }} request
     */
    async callAction({ action, params, self }) {
        if (!this.#transport) {
            throw new AdapterError('onebot12 适配器尚未启动', { retcode: RetCode.NETWORK_ERROR });
        }
        if (!this.capabilities.supportsAction(action)) {
            return {
                status: 'failed',
                retcode: RetCode.UNSUPPORTED_ACTION,
                data: null,
                message: `onebot12 未声明动作 ${action}（可在 config.actions 中补充扩展动作）`,
            };
        }
        const raw = await this.#transport.send({ action, params, self });
        return normalizeResponse(raw);
    }

    #createTransport() {
        const config = this.config;
        switch (this.transportKind) {
            case Transport.WS_CLIENT:
                if (!config.url) throw new AdapterError('ws-client 需要 url 配置', { retcode: RetCode.BAD_PARAM });
                return new WsClient({
                    url: config.url,
                    name: this.id,
                    accessToken: config.access_token,
                    protocols: config.protocols,
                    reconnect: config.reconnect,
                });

            case Transport.WS_SERVER:
                return new WsServerTransport({
                    host: config.host,
                    name: this.id,
                    port: config.port,
                    path: config.path,
                    accessToken: config.access_token,
                });

            case Transport.HTTP:
                if (!config.url) throw new AdapterError('http 需要 url 配置', { retcode: RetCode.BAD_PARAM });
                return new HttpTransport({
                    url: config.url,
                    accessToken: config.access_token,
                    timeout: config.timeout,
                    event_enabled: config.event_enabled,
                    event_interval: config.event_interval,
                    event_buffer_size: config.event_buffer_size,
                    onebotVersion: ONEBOT_VERSION,
                    impl: IMPL,
                });

            case Transport.WEBHOOK:
                return new WebhookTransport({
                    host: config.host,
                    port: config.port,
                    path: config.path,
                    accessToken: config.access_token,
                    action_url: config.action_url,
                    queue_limit: config.queue_limit,
                    onebotVersion: ONEBOT_VERSION,
                    impl: IMPL,
                });

            default:
                throw new AdapterError(`onebot12 不支持的 transport: ${this.transportKind}`, {
                    retcode: RetCode.BAD_PARAM,
                });
        }
    }

    async #onEvent(raw) {
        try {
            const event = normalizeEvent(raw);

            if (event.type === 'meta') {
                if (event.detail_type === 'status_update') {
                    for (const bot of parseStatusUpdate(event)) {
                        this.#upsert(bot.self, bot.online);
                    }
                } else if (event.detail_type === 'connect') {
                    void this.#discoverSelf();
                }
            }

            if (event.self && !Array.isArray(event.self)) {
                // 归一后的身份才是账号表里的路由键，事件必须跟着走，
                // 否则实现端换个 platform 叫法就会导致消息全部对不上账号
                const record = this.#upsert(event.self, true);
                if (record) event.self = { ...record.self };
            }

            await this.emit(event);
        } catch (error) {
            logger.warn(`事件分发失败: ${error instanceof Error ? error.message : error}`);
        }
    }

    #upsert(self, online) {
        if (!self || self.user_id === undefined || self.user_id === null || String(self.user_id) === '') return null;

        // platform 以配置为准：实现端的命名习惯未必与我们一致，直接采信会把
        // 同一个身份拆成两个路由键（qq:123 与 zulip:123），事件与账号对不上。
        const declared = typeof this.config.platform === 'string' ? this.config.platform : '';
        const reported = typeof self.platform === 'string' ? self.platform : '';
        if (declared && reported && reported !== declared && !this.#platformWarned) {
            this.#platformWarned = true;
            logger.warn(`${this.id} 实现端上报 platform=${reported}，与配置 ${declared} 不一致，已按配置归一`);
        }
        const platform = declared || reported;
        if (!platform) return null;

        const normalized = { platform, user_id: String(self.user_id) };
        const key = `${normalized.platform}:${normalized.user_id}`;
        const existing = this.#accounts.get(key);
        if (existing) {
            existing.online = online;
            return existing;
        }
        const record = { self: normalized, online, info: null };
        this.#accounts.set(key, record);
        // 自动发现：通知内核注册未声明的账号
        this.context.discoverAccount?.(normalized);
        return record;
    }

    /**
     * 通过 `get_status` 发现自身账号
     *
     * `get_status` 是规范要求**必须实现**的元动作，响应里的 `bots` 是本连接上的
     * 全部机器人账号 —— 多账号实现也能一次发现完。
     * 不用 `get_self_info`：它是可选动作（可能返回 10002），且响应中没有 platform。
     */
    async #discoverSelf() {
        if (this.#discovering || !this.#transport) return;
        // webhook 未配置 action_url 时没有动作响应通道，查询无意义且会污染队列
        if (this.#transport.supportsQuery === false) return;
        this.#discovering = true;
        try {
            const raw = await this.#transport.send({ action: 'get_status', params: {} });
            const response = normalizeResponse(raw);
            if (response.status !== 'ok') {
                logger.debug(`get_status 失败：${response.message || response.retcode}`);
                return;
            }

            const bots = parseStatusUpdate({ status: response.data });
            if (!bots.length) {
                logger.debug('get_status 未返回机器人账号，等待 status_update 事件');
                return;
            }
            for (const bot of bots) {
                this.#upsert(bot.self, bot.online);
            }
        } catch (error) {
            logger.debug(`get_status 失败: ${error instanceof Error ? error.message : error}`);
        } finally {
            this.#discovering = false;
        }
    }
}

export function createOneBot12Adapter(options) {
    return new OneBot12Adapter(options);
}
