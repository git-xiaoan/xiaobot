import { WebSocket } from 'ws';
import { EchoTracker } from './echo-tracker.js';
import { ActionError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { logger } from '../../shared/logger/logger.js';

/**
 * 通用 WebSocket 客户端
 *
 * OneBot v12 的正向 WS 与 OneBot v11 的正向 WS 在传输层完全一致：
 * 发送 `{ action, params, echo }`，接收 `{ status, retcode, data, echo }`。
 * 因此这里只做传输，事件与动作的语义翻译交给各适配器。
 */
export class WsClient {
    #socket = null;
    #tracker = new EchoTracker('ws-');
    #ready;
    #resolveReady = null;
    #rejectReady = null;
    #stopped = false;
    #reconnectTimer = null;
    #attempt = 0;
    #handlers = {};

    /**
     * @param {{ url: string, accessToken?: string, protocols?: string[], headers?: Record<string, string>,
     *   reconnect?: { interval?: number, maxInterval?: number, enabled?: boolean } }} options
     */
    constructor(options) {
        this.url = options.url;
        this.accessToken = options.accessToken ?? '';
        this.protocols = options.protocols ?? [];
        this.headers = options.headers ?? {};
        this.reconnect = {
            enabled: options.reconnect?.enabled ?? true,
            interval: options.reconnect?.interval ?? 3000,
            maxInterval: options.reconnect?.maxInterval ?? 30_000,
        };
    }

    /** 是否已连接 */
    get connected() {
        return this.#socket?.readyState === WebSocket.OPEN;
    }

    /**
     * 启动并等待首次连接完成
     * @param {{ onEvent: (payload: any) => void, onOpen?: () => void, onClose?: () => void }} handlers
     */
    async start(handlers) {
        this.#handlers = handlers;
        this.#stopped = false;
        this.#ready = new Promise((resolve, reject) => {
            this.#resolveReady = resolve;
            this.#rejectReady = reject;
        });
        this.#connect();
        return this.#ready;
    }

    #connect() {
        if (this.#stopped) return;

        const headers = { ...this.headers };
        if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;

        const socket = new WebSocket(this.url, this.protocols, { headers });
        this.#socket = socket;

        socket.on('open', () => {
            this.#attempt = 0;
            // 首次连接由内核打「适配器 xx 已连接」，重连由 reportConnected() 补「已重新连上」；
            // 这里只留排查用的细节
            logger.debug(`WebSocket 已连接: ${this.url}`);
            this.#resolveReady?.();
            this.#resolveReady = null;
            this.#handlers.onOpen?.();
        });

        socket.on('message', (data, isBinary) => {
            if (isBinary) {
                logger.warn('收到 binary 消息，当前仅支持 JSON');
                return;
            }
            this.#handleMessage(data.toString('utf8'));
        });

        socket.on('error', (error) => {
            if (this.#resolveReady) {
                this.#rejectReady?.(error);
                this.#resolveReady = null;
                this.#rejectReady = null;
            }
            logger.warn(`WebSocket 错误: ${error.message}`);
        });

        socket.on('close', (code) => {
            this.#tracker.failAll(`WebSocket 已关闭（code=${code}）`);
            this.#handlers.onClose?.();
            if (!this.#stopped && this.reconnect.enabled) this.#scheduleReconnect();
        });
    }

    #handleMessage(text) {
        let payload;
        try {
            payload = JSON.parse(text);
        } catch {
            logger.warn('收到非 JSON 消息，已忽略');
            return;
        }

        // 动作响应带 echo；事件带 type。优先按 echo 匹配。
        if (payload && typeof payload.echo === 'string' && this.#tracker.settle(payload.echo, payload)) return;
        if (payload && (payload.type || payload.post_type)) {
            this.#handlers.onEvent?.(payload);
            return;
        }
        logger.debug('收到无法归类消息，已忽略');
    }

    #scheduleReconnect() {
        this.#attempt += 1;
        const base = this.reconnect.interval * Math.min(2 ** (this.#attempt - 1), 8);
        const delay = Math.min(base, this.reconnect.maxInterval) + Math.floor(Math.random() * 250);
        logger.info(`${Math.round(delay)}ms 后重连（第 ${this.#attempt} 次）`);
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            this.#connect();
        }, delay);
        this.#reconnectTimer.unref?.();
    }

    /**
     * 发送动作请求并等待响应
     * @param {{ action: string, params?: Record<string, any>, timeoutMs?: number }} request
     */
    async send(request) {
        if (!this.connected) {
            throw new ActionError('WebSocket 未连接', RetCode.NETWORK_ERROR);
        }
        const { echo, promise } = this.#tracker.create(request.timeoutMs ?? 30_000);
        this.#socket.send(JSON.stringify({ action: request.action, params: request.params ?? {}, echo }));
        return promise;
    }

    /** 直接发送任意 JSON */
    sendRaw(payload) {
        if (!this.connected) throw new ActionError('WebSocket 未连接', RetCode.NETWORK_ERROR);
        this.#socket.send(JSON.stringify(payload));
    }

    async stop() {
        this.#stopped = true;
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        this.#tracker.failAll('适配器已停止');
        const socket = this.#socket;
        this.#socket = null;
        if (!socket) return;
        await new Promise((resolve) => {
            if (socket.readyState === WebSocket.CLOSED) {
                resolve();
                return;
            }
            socket.once('close', resolve);
            socket.close();
            const timer = setTimeout(() => {
                socket.terminate();
                resolve();
            }, 2000);
            timer.unref?.();
        });
    }
}
