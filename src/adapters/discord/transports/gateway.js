import { WebSocket } from 'ws';
import { withTimeout } from '../../../shared/util.js';
import { logger } from '../../../shared/logger/logger.js';

/** Discord Gateway 默认地址（v10，JSON 编码） */
export const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';

/** READY 等待的默认上限 */
export const DEFAULT_READY_TIMEOUT = 15_000;

/**
 * Discord Gateway 传输（v10 最小实现）
 *
 * 用 `ws` 作为客户端，覆盖机器人接入所需的子集：
 * - op 10 hello → 启动心跳（op 1）并发送 identify（op 2）
 * - op 11 心跳 ACK → 视为健康
 * - op 0 dispatch → 交给上层映射
 * - op 7 / op 9 → 断开后重连
 *
 * 不做 resume：重连后重新 identify，不持久化 session_id / seq。
 * 不做分片（sharding）。心跳按 hello 给出的间隔发送，首跳立即发送。
 */
export class DiscordGatewayTransport {
    #socket = null;
    #heartbeatTimer = null;
    #reconnectTimer = null;
    #stopped = false;
    /** @type {number | null} */
    #seq = null;
    #selfId = null;
    #handlers = {};
    /** @type {Array<(userId: string | null) => void>} */
    #readyWaiters = [];
    /** 连续失败次数：连上即清零 */
    #attempt = 0;

    /**
     * @param {{ url?: string, name?: string, token: string, intents: number,
     *   reconnect?: { enabled?: boolean, interval?: number } }} options
     */
    constructor(options) {
        this.url = options.url || DEFAULT_GATEWAY_URL;
        /** 日志里的名字（适配器实例名） */
        this.name = options.name ?? 'discord';
        this.token = options.token;
        this.intents = options.intents;
        const reconnect = options.reconnect ?? {};
        // 固定间隔重连，不做退避
        this.reconnect = {
            enabled: reconnect.enabled ?? true,
            interval: reconnect.interval ?? 5000,
        };
    }

    /** READY 中记录的自身 user_id */
    get selfId() {
        return this.#selfId;
    }

    /** 当前是否已连接 */
    get connected() {
        return this.#socket?.readyState === WebSocket.OPEN;
    }

    /**
     * 建立连接（不等待 READY）
     * @param {{ onEvent?: (packet: { t: string, d: any }) => void,
     *   onReady?: (info: { user_id: string }) => void,
     *   onOpen?: () => void, onClose?: () => void }} handlers
     */
    async start(handlers = {}) {
        this.#handlers = handlers;
        this.#stopped = false;
        this.#attempt = 0;
        this.#connect();
    }

    /**
     * 等待 READY，超时只告警（由调用方决定）
     * @param {number} [timeoutMs]
     * @returns {Promise<string | null>}
     */
    async waitReady(timeoutMs = DEFAULT_READY_TIMEOUT) {
        if (this.#selfId) return this.#selfId;
        const promise = new Promise((resolve) => this.#readyWaiters.push(resolve));
        try {
            return await withTimeout(promise, timeoutMs, '等待 Discord READY 超时');
        } catch (error) {
            logger.warn(error instanceof Error ? error.message : String(error));
            return null;
        }
    }

    #connect() {
        if (this.#stopped) return;

        const socket = new WebSocket(this.url);
        this.#socket = socket;

        socket.on('open', () => {
            this.#attempt = 0;
            logger.info(`适配器 ${this.name} 连接成功 ${this.url}`);
            this.#handlers.onOpen?.();
        });

        socket.on('message', (data, isBinary) => {
            if (isBinary) {
                logger.warn('Discord Gateway 收到二进制消息，已忽略');
                return;
            }
            this.#handlePayload(data.toString('utf8'));
        });

        socket.on('error', (error) => {
            logger.debug(`Discord Gateway 错误: ${error.message}`);
        });

        socket.on('close', (code, reason) => {
            if (this.#socket !== socket) return;
            this.#socket = null;
            this.#stopHeartbeat();
            logger.debug(`Discord Gateway 已断开（code=${code}${reason?.length ? `, ${reason}` : ''}）`);
            this.#handlers.onClose?.();
            if (this.#stopped) return;
            if (!this.reconnect.enabled) {
                logger.warn(`适配器 ${this.name} 连接已断开（code=${code}），未启用重连`);
                return;
            }
            this.#scheduleReconnect();
        });
    }

    /**
     * 处理一条 Gateway 数据包
     * @param {string} text
     */
    #handlePayload(text) {
        let packet;
        try {
            packet = JSON.parse(text);
        } catch {
            logger.warn('Discord Gateway 收到非 JSON 数据，已忽略');
            return;
        }

        if (typeof packet?.s === 'number') this.#seq = packet.s;

        switch (packet?.op) {
            case 10:
                this.#startHeartbeat(packet.d?.heartbeat_interval);
                this.#identify();
                break;

            case 11:
                logger.debug('Discord Gateway 心跳已确认');
                break;

            case 1:
                // 服务端主动要求心跳
                this.#sendHeartbeat();
                break;

            case 7:
                logger.debug('Discord Gateway 要求重连（op=7）');
                this.#forceReconnect('收到服务端重连指令');
                break;

            case 9:
                logger.debug('Discord Gateway 会话失效（op=9），将重新 identify');
                this.#forceReconnect('会话失效');
                break;

            case 0:
                this.#dispatch(packet.t, packet.d);
                break;

            default:
                logger.debug(`Discord Gateway 忽略 op=${packet?.op}`);
                break;
        }
    }

    /**
     * 分发 dispatch 事件
     * @param {string} eventName
     * @param {any} data
     */
    #dispatch(eventName, data) {
        if (eventName === 'READY') {
            const userId = data?.user?.id;
            if (userId === undefined || userId === null) {
                logger.warn('Discord READY 缺少 user.id，无法确定自身身份');
                return;
            }
            this.#selfId = String(userId);
            logger.debug(`Discord READY: ${data?.user?.username ?? ''} (${this.#selfId})`);
            this.#settleReady(this.#selfId);
            this.#handlers.onReady?.({ user_id: this.#selfId });
            return;
        }

        this.#handlers.onEvent?.({ t: String(eventName ?? ''), d: data });
    }

    /** 发送 identify（op 2） */
    #identify() {
        logger.info(`Discord identify（intents=${this.intents}）`);
        this.#send({
            op: 2,
            d: {
                token: this.token,
                intents: this.intents,
                properties: { os: 'linux', browser: 'xiaobot', device: 'xiaobot' },
            },
        });
    }

    /**
     * 启动心跳
     * @param {unknown} intervalMs
     */
    #startHeartbeat(intervalMs) {
        this.#stopHeartbeat();
        const interval = Number(intervalMs);
        const delay = Number.isFinite(interval) && interval > 0 ? interval : 41_250;

        // 首跳立即发送，省去 jitter；后续按 hello 给出的间隔
        this.#sendHeartbeat();
        this.#heartbeatTimer = setInterval(() => this.#sendHeartbeat(), delay);
        this.#heartbeatTimer.unref?.();
    }

    #sendHeartbeat() {
        this.#send({ op: 1, d: this.#seq });
    }

    #stopHeartbeat() {
        if (this.#heartbeatTimer) {
            clearInterval(this.#heartbeatTimer);
            this.#heartbeatTimer = null;
        }
    }

    /**
     * 发送数据包
     * @param {any} payload
     */
    #send(payload) {
        const socket = this.#socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) return false;
        try {
            socket.send(JSON.stringify(payload));
            return true;
        } catch (error) {
            logger.warn(`Discord Gateway 发送失败: ${error instanceof Error ? error.message : error}`);
            return false;
        }
    }

    /** 主动重连：不 resume，直接重新握手 */
    #forceReconnect(reason = '连接失败') {
        const socket = this.#socket;
        this.#socket = null;
        this.#stopHeartbeat();

        if (socket && socket.readyState !== WebSocket.CLOSED) {
            try {
                socket.terminate();
            } catch {
                // 忽略关闭异常
            }
        }
        if (this.#stopped) return;
        this.#scheduleReconnect(reason);
    }

    /** 固定间隔重连 */
    #scheduleReconnect(reason = '连接失败') {
        if (this.#stopped || !this.reconnect.enabled) return;
        if (this.#reconnectTimer) return;

        this.#attempt += 1;
        const delay = this.reconnect.interval;
        logger.warn(`适配器 ${this.name} ${reason}，正在重连（第 ${this.#attempt} 次），${delay}ms 后重试`);
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            this.#connect();
        }, delay);
        this.#reconnectTimer.unref?.();
    }

    /**
     * 唤醒所有等待 READY 的调用方
     * @param {string | null} userId
     */
    #settleReady(userId) {
        if (!this.#readyWaiters.length) return;
        const waiters = this.#readyWaiters;
        this.#readyWaiters = [];
        for (const resolve of waiters) {
            resolve(userId);
        }
    }

    /** 关闭连接，之后不再重连；可重复调用 */
    async stop() {
        this.#stopped = true;
        this.#stopHeartbeat();

        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }

        const socket = this.#socket;
        this.#socket = null;
        if (socket && socket.readyState !== WebSocket.CLOSED) {
            try {
                socket.close(1000, 'adapter stopped');
            } catch {
                // 忽略关闭异常
            }
        }

        this.#selfId = null;
        this.#seq = null;
        this.#handlers = {};
        // 防止 stop 后仍有调用方卡在 waitReady
        this.#settleReady(null);
    }
}
