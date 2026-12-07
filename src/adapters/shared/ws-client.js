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
 * 连接状态日志也在这里：只有传输层看得到重连次数，适配器与内核都看不到。
 */
export class WsClient {
    #socket = null;
    #tracker = new EchoTracker('ws-');
    #ready;
    #resolveReady = null;
    #rejectReady = null;
    #stopped = false;
    #reconnectTimer = null;
    /** 连续失败次数：连上即清零，重连日志据此报「第 N 次」 */
    #attempt = 0;
    #handlers = {};

    /**
     * @param {{ url: string, name?: string, accessToken?: string, protocols?: string[],
     *   headers?: Record<string, string>, reconnect?: { interval?: number, enabled?: boolean } }} options
     */
    constructor(options) {
        this.url = options.url;
        /** 日志里的名字（适配器实例名） */
        this.name = options.name ?? 'ws-client';
        this.accessToken = options.accessToken ?? '';
        this.protocols = options.protocols ?? [];
        this.headers = options.headers ?? {};
        // 固定间隔重连，不做退避
        this.reconnect = {
            enabled: options.reconnect?.enabled ?? true,
            interval: options.reconnect?.interval ?? 5000,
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
        this.#attempt = 0;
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
            logger.info(`适配器 ${this.name} 连接成功 ${this.url}`);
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
            logger.debug(`WebSocket 错误: ${error.message}`);
        });

        socket.on('close', (code) => {
            // open 之前就关闭（未触发 error）时也要让 start() 结束等待，否则会永久挂起
            if (this.#resolveReady) {
                this.#rejectReady?.(new ActionError(`WebSocket 在连接完成前关闭（code=${code}）`, RetCode.NETWORK_ERROR));
                this.#resolveReady = null;
                this.#rejectReady = null;
            }
            this.#tracker.failAll(`WebSocket 已关闭（code=${code}）`);
            this.#handlers.onClose?.();
            if (this.#stopped) return;
            if (!this.reconnect.enabled) {
                logger.warn(`适配器 ${this.name} 连接已断开（code=${code}），未启用重连`);
                return;
            }
            this.#scheduleReconnect();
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
        const delay = this.reconnect.interval;
        logger.warn(`适配器 ${this.name} 连接失败，正在重连（第 ${this.#attempt} 次），${delay}ms 后重试`);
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
        // 若 start() 还在等首连，先让它结束等待：否则调用方会永久挂起
        if (this.#resolveReady) {
            this.#rejectReady?.(new ActionError('适配器已停止', RetCode.NETWORK_ERROR));
            this.#resolveReady = null;
            this.#rejectReady = null;
        }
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
