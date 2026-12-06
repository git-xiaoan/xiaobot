import { WebSocket } from 'ws';
import { ActionError } from '../../../shared/errors.js';
import { RetCode } from '../../../shared/retcode.js';
import { logger } from '../../../shared/logger/logger.js';

/** 网关未下发心跳间隔时的兜底值（毫秒） */
const DEFAULT_HEARTBEAT = 45_000;

/**
 * QQ 频道网关传输
 *
 * 协议要点：
 * - 连接后服务端下发 `op: 10`（hello），其中 `d.heartbeat_interval` 为心跳间隔
 * - 客户端发送 `op: 2`（identify）完成鉴权
 * - 定时发送 `op: 1`（heartbeat），`d` 为最近一次事件序号
 * - `op: 0`（dispatch）承载业务事件，`t` 为事件名，`s` 为序号
 * - `op: 7` 要求重连，`op: 9` 表示会话失效
 *
 * 当前不实现 session resume（`op: 6`）：重连后一律重新 identify，
 * 由服务端补发缺失事件，逻辑更简单，也不会引入 resume 失败的分支。
 */
export class GatewayTransport {
    #socket = null;
    #heartbeatTimer = null;
    #heartbeatInterval = DEFAULT_HEARTBEAT;
    #lastSeq = null;
    #reconnectTimer = null;
    #attempt = 0;
    #stopped = false;
    #identified = false;
    #readyInfo = null;
    #readyResolve = null;
    #readyPromise;

    /**
     * @param {{ gatewayUrl?: string, rest: any, intents: number,
     *   reconnect?: { enabled?: boolean, interval?: number, maxInterval?: number },
     *   onReady?: (d: any) => void, onDispatch?: (payload: any) => void,
     *   onOpen?: () => void, onClose?: () => void }} options
     */
    constructor(options) {
        this.gatewayUrl = options.gatewayUrl ?? '';
        this.rest = options.rest;
        this.intents = options.intents;
        this.onReady = options.onReady;
        this.onDispatch = options.onDispatch;
        this.onOpen = options.onOpen;
        this.onClose = options.onClose;
        this.reconnect = {
            enabled: options.reconnect?.enabled ?? true,
            interval: options.reconnect?.interval ?? 3000,
            maxInterval: options.reconnect?.maxInterval ?? 30_000,
        };
        this.#readyPromise = new Promise((resolve) => {
            this.#readyResolve = resolve;
        });
    }

    /** 当前是否已连上网关 */
    get connected() {
        return this.#socket !== null && this.#socket.readyState === WebSocket.OPEN;
    }

    /** 最近一次事件序号，便于排障 */
    get lastSeq() {
        return this.#lastSeq;
    }

    /**
     * 建立连接（首次连接失败会抛出，是否重连由内部配置决定）
     */
    async start() {
        this.#stopped = false;
        const url = await this.#resolveUrl();
        this.gatewayUrl = url;
        await this.#open(url);
    }

    /**
     * 等待 READY
     * @param {number} [timeoutMs]
     * @returns {Promise<any>}
     */
    waitReady(timeoutMs) {
        if (this.#readyInfo) return Promise.resolve(this.#readyInfo);
        if (!timeoutMs || timeoutMs <= 0) return this.#readyPromise;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('等待 QQ 频道网关 READY 超时')), timeoutMs);
            timer.unref?.();
            this.#readyPromise.then((info) => {
                clearTimeout(timer);
                resolve(info);
            });
        });
    }

    /** 关闭连接并停止重连，可重复调用 */
    async stop() {
        this.#stopped = true;
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        this.#stopHeartbeat();

        const socket = this.#socket;
        this.#socket = null;
        this.#identified = false;
        if (!socket) return;

        await new Promise((resolve) => {
            if (socket.readyState === WebSocket.CLOSED) {
                resolve();
                return;
            }
            const timer = setTimeout(() => {
                socket.terminate();
                resolve();
            }, 2000);
            timer.unref?.();
            socket.once('close', () => {
                clearTimeout(timer);
                resolve();
            });
            socket.close();
        });
    }

    /** 解析网关地址：显式配置优先，否则向开放平台查询 */
    async #resolveUrl() {
        if (this.gatewayUrl) return this.gatewayUrl;
        const data = await this.rest.getGateway();
        const url = String(data?.url ?? '');
        if (!url) throw new ActionError('QQ 频道网关地址为空', RetCode.PLATFORM_ERROR);
        return url;
    }

    /**
     * 建立一次 WS 连接
     * @param {string} url
     */
    #open(url) {
        if (this.#stopped) return Promise.resolve();

        return new Promise((resolve, reject) => {
            let settled = false;
            const settle = (error) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve();
            };

            const socket = new WebSocket(url);
            this.#socket = socket;

            socket.on('open', () => {
                // 首次连接由内核打「适配器 xx 已连接」，重连由 reportConnected() 补「已重新连上」；
                // 传输层只留排查用的细节
                logger.debug('QQ 频道网关已连接');
                this.onOpen?.();
                settle(null);
            });

            socket.on('message', (data, isBinary) => {
                if (isBinary) {
                    logger.warn('QQ 频道网关收到 binary 消息，已忽略');
                    return;
                }
                this.#handleMessage(data.toString('utf8'));
            });

            socket.on('error', (error) => {
                logger.warn(`QQ 频道网关错误: ${error.message}`);
                settle(error);
            });

            socket.on('close', (code) => {
                this.#onClose(socket, code);
                // 若在 open 之前就关闭，避免 start 永远挂起
                settle(new ActionError(`QQ 频道网关连接已关闭（code=${code}）`, RetCode.NETWORK_ERROR));
            });
        });
    }

    #onClose(socket, code) {
        // 旧连接的 close 事件可能晚于新连接建立，忽略它避免误清新连接
        if (this.#socket !== socket) return;
        this.#stopHeartbeat();
        this.#identified = false;
        this.#socket = null;
        if (this.#stopped) return;

        logger.warn(`QQ 频道网关已断开（code=${code}）`);
        this.onClose?.();
        this.#scheduleReconnect();
    }

    #scheduleReconnect() {
        if (this.#stopped || !this.reconnect.enabled || this.#reconnectTimer) return;

        this.#attempt += 1;
        const base = this.reconnect.interval * Math.min(2 ** (this.#attempt - 1), 8);
        const delay = Math.min(base, this.reconnect.maxInterval) + Math.floor(Math.random() * 250);
        logger.info(`${Math.round(delay)}ms 后重连 QQ 频道网关（第 ${this.#attempt} 次）`);

        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            if (this.#stopped) return;
            this.#open(this.gatewayUrl).catch((error) => {
                logger.warn(`QQ 频道网关重连失败: ${error.message}`);
                this.#scheduleReconnect();
            });
        }, delay);
        this.#reconnectTimer.unref?.();
    }

    /** 处理网关下行消息 */
    #handleMessage(text) {
        let payload;
        try {
            payload = JSON.parse(text);
        } catch {
            logger.warn('QQ 频道网关收到非 JSON 消息，已忽略');
            return;
        }
        if (!payload || typeof payload !== 'object') return;

        switch (payload.op) {
            case 10: {
                const interval = Number(payload.d?.heartbeat_interval);
                this.#heartbeatInterval = Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_HEARTBEAT;
                this.#startHeartbeat();
                void this.#identify();
                break;
            }

            case 11:
                logger.debug('QQ 频道网关心跳已确认');
                break;

            case 1:
                // 服务端主动要求立即心跳
                this.#sendHeartbeat();
                break;

            case 0:
                this.#onDispatch(payload);
                break;

            case 7:
                logger.warn('QQ 频道网关要求重连（op=7）');
                this.#requestReconnect();
                break;

            case 9:
                logger.warn('QQ 频道会话失效（op=9），将重新鉴权');
                this.#requestReconnect();
                break;

            default:
                logger.debug(`QQ 频道网关未处理的 op=${payload.op}`);
                break;
        }
    }

    async #identify() {
        if (this.#identified || !this.connected) return;
        this.#identified = true;

        try {
            const token = await this.rest.ensureToken();
            this.#send({
                op: 2,
                d: {
                    token: `QQBot ${token}`,
                    intents: this.intents,
                    shard: [0, 1],
                    properties: {},
                },
            });
            logger.info(`QQ 频道网关鉴权已发送（intents=${this.intents}）`);
        } catch (error) {
            this.#identified = false;
            logger.error(`QQ 频道网关鉴权失败: ${error instanceof Error ? error.message : error}`);
            this.#requestReconnect();
        }
    }

    #onDispatch(payload) {
        if (Number.isInteger(payload.s)) this.#lastSeq = payload.s;

        if (payload.t === 'READY') {
            this.#attempt = 0;
            this.#readyInfo = payload.d ?? {};
            this.#readyResolve?.(this.#readyInfo);
            this.#readyResolve = null;
            try {
                this.onReady?.(payload.d ?? {});
            } catch (error) {
                logger.warn(`READY 处理失败: ${error instanceof Error ? error.message : error}`);
            }
            return;
        }

        try {
            this.onDispatch?.(payload);
        } catch (error) {
            logger.warn(`QQ 频道事件处理失败: ${error instanceof Error ? error.message : error}`);
        }
    }

    #startHeartbeat() {
        this.#stopHeartbeat();
        this.#heartbeatTimer = setInterval(() => this.#sendHeartbeat(), this.#heartbeatInterval);
        this.#heartbeatTimer.unref?.();
    }

    #stopHeartbeat() {
        if (!this.#heartbeatTimer) return;
        clearInterval(this.#heartbeatTimer);
        this.#heartbeatTimer = null;
    }

    #sendHeartbeat() {
        this.#send({ op: 1, d: this.#lastSeq ?? null });
    }

    /** 触发一次重连；不做 session resume，重连后重新 identify */
    #requestReconnect() {
        this.#attempt = 0;
        const socket = this.#socket;
        if (!socket) {
            this.#scheduleReconnect();
            return;
        }
        if (socket.readyState === WebSocket.CLOSED) {
            this.#scheduleReconnect();
            return;
        }
        socket.close();
    }

    #send(payload) {
        const socket = this.#socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) return false;
        try {
            socket.send(JSON.stringify(payload));
            return true;
        } catch (error) {
            logger.warn(`QQ 频道网关发送失败: ${error instanceof Error ? error.message : error}`);
            return false;
        }
    }
}
