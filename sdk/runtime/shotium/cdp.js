import { WebSocket } from 'ws';

/**
 * 最小 CDP 客户端
 *
 * 只实现三件事：发命令、收响应、按 session 收事件。
 *
 * 协议参考：https://chromedevtools.github.io/devtools-protocol/
 */

/** 单条命令的默认超时（毫秒） */
const DEFAULT_TIMEOUT = 20_000;

export class CdpError extends Error {
    constructor(message, { method = '', code = 0 } = {}) {
        super(message);
        this.name = 'CdpError';
        this.method = method;
        this.code = code;
    }
}

export class CdpConnection {
    /** @type {WebSocket | null} */
    #socket = null;
    #seq = 0;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any, method: string }>} */
    #pending = new Map();
    /** @type {Array<{ method: string, sessionId: string | null, handler: Function }>} */
    #listeners = [];
    #closed = false;

    /** @param {string} url 浏览器的 webSocketDebuggerUrl */
    constructor(url) {
        this.url = url;
    }

    get connected() {
        return this.#socket?.readyState === WebSocket.OPEN;
    }

    /** 建立连接；失败时抛出带原因的 CdpError */
    async connect() {
        const socket = new WebSocket(this.url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
        this.#socket = socket;

        socket.on('message', (data) => this.#onMessage(data));

        socket.on('close', (code) => {
            this.#closed = true;
            this.#failAll(new CdpError(`CDP 连接已关闭（code=${code}）`));
        });

        await new Promise((resolve, reject) => {
            const onOpen = () => {
                socket.off('error', onError);
                resolve(undefined);
            };
            const onError = (error) => {
                socket.off('open', onOpen);
                reject(new CdpError(`无法连接浏览器调试端口: ${error.message}`));
            };
            socket.once('open', onOpen);
            socket.once('error', onError);
        });

        return this;
    }

    /**
     * 发送命令
     * @param {string} method
     * @param {Record<string, any>} [params]
     * @param {{ sessionId?: string, timeout?: number }} [options]
     */
    send(method, params = {}, options = {}) {
        if (!this.connected) return Promise.reject(new CdpError(`发送 ${method} 时连接已断开`, { method }));

        const id = (this.#seq += 1);
        const timeout = options.timeout ?? DEFAULT_TIMEOUT;
        const payload = { id, method, params };
        if (options.sessionId) payload.sessionId = options.sessionId;

        const promise = new Promise((resolve, reject) => {
            const timer =
                timeout > 0
                    ? setTimeout(() => {
                          this.#pending.delete(id);
                          reject(new CdpError(`${method} 超时（${timeout}ms）`, { method }));
                      }, timeout)
                    : null;
            timer?.unref?.();
            this.#pending.set(id, { resolve, reject, timer, method });
        });

        this.#socket.send(JSON.stringify(payload));
        return promise;
    }

    /**
     * 等待一次事件
     *
     * 事件可能在 `send()` 之后、`await` 之前就到达，
     * 因此调用方要在发命令之前先拿到 Promise。
     *
     * @param {string} method 事件名，如 `Page.loadEventFired`
     * @param {{ sessionId?: string, timeout?: number }} [options]
     * @returns {{ promise: Promise<any>, cancel: () => void }}
     */
    waitEvent(method, options = {}) {
        const timeout = options.timeout ?? DEFAULT_TIMEOUT;
        let entry = null;
        let timer = null;

        const promise = new Promise((resolve, reject) => {
            entry = {
                method,
                sessionId: options.sessionId ?? null,
                handler: (params) => {
                    cleanup();
                    resolve(params);
                },
            };
            this.#listeners.push(entry);
            timer =
                timeout > 0
                    ? setTimeout(() => {
                          cleanup();
                          reject(new CdpError(`等待事件 ${method} 超时（${timeout}ms）`, { method }));
                      }, timeout)
                    : null;
            timer?.unref?.();
        });

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            if (!entry) return;
            const index = this.#listeners.indexOf(entry);
            if (index >= 0) this.#listeners.splice(index, 1);
            entry = null;
        };

        return { promise, cancel: cleanup };
    }

    close() {
        this.#closed = true;
        this.#failAll(new CdpError('CDP 连接已主动关闭'));
        const socket = this.#socket;
        this.#socket = null;
        if (socket && socket.readyState === WebSocket.OPEN) socket.close();
    }

    // ── 内部 ────────────────────────────────────────────

    #onMessage(data) {
        let payload;
        try {
            payload = JSON.parse(data.toString('utf8'));
        } catch {
            return;
        }

        if (payload.id !== undefined) {
            const entry = this.#pending.get(payload.id);
            if (!entry) return;
            this.#pending.delete(payload.id);
            if (entry.timer) clearTimeout(entry.timer);
            if (payload.error) {
                entry.reject(
                    new CdpError(`${entry.method} 失败: ${payload.error.message}`, {
                        method: entry.method,
                        code: payload.error.code ?? 0,
                    })
                );
            } else {
                entry.resolve(payload.result ?? {});
            }
            return;
        }

        if (!payload.method) return;
        // 事件按 session 隔离：同一事件名可能来自多个标签页
        for (const listener of [...this.#listeners]) {
            if (listener.method !== payload.method) continue;
            if (listener.sessionId && listener.sessionId !== payload.sessionId) continue;
            listener.handler(payload.params ?? {});
        }
    }

    #failAll(error) {
        for (const [, entry] of this.#pending) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(error);
        }
        this.#pending.clear();
        this.#listeners = [];
    }
}
