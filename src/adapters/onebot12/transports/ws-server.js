import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { EchoTracker } from '../../shared/echo-tracker.js';
import { checkAuth } from '../../shared/auth.js';
import { closeServer, listen } from '../../shared/http-server.js';
import { ActionError } from '../../../shared/errors.js';
import { RetCode } from '../../../shared/retcode.js';
import { toAltMessage } from '../../../shared/message/message.js';
import { logger } from '../../../shared/logger/logger.js';

/**
 * 反向 WebSocket 传输（实现端作为客户端连入，我们作为服务端）
 *
 * 一条连接可承载多个账号；发送动作时按 self 选择连接。
 */
export class WsServerTransport {
    #server = null;
    #wss = null;
    /** @type {Map<WebSocket, { tracker: EchoTracker, selfKeys: Set<string> }>} */
    #clients = new Map();
    #onEvent = null;
    #port;

    constructor(options) {
        this.host = options.host ?? '0.0.0.0';
        this.port = options.port ?? 0;
        this.path = options.path ?? '/';
        this.accessToken = options.accessToken ?? '';
        this.#port = this.port;
    }

    /** 实际监听端口（支持 port=0 由系统分配） */
    get actualPort() {
        return this.#port;
    }

    /** 当前连接数 */
    get clientCount() {
        return this.#clients.size;
    }

    /**
     * 启动服务
     * @param {{ onEvent: (event: any) => void }} handlers
     */
    async start(handlers) {
        this.#onEvent = handlers.onEvent;

        const server = http.createServer((req, res) => {
            res.writeHead(404).end('Not Found');
        });

        const wss = new WebSocketServer({ noServer: true });
        this.#wss = wss;

        server.on('upgrade', (req, socket, head) => {
            const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

            if (url.pathname !== this.path) {
                socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
                socket.destroy();
                return;
            }
            if (!checkAuth({ headers: req.headers, query: url.searchParams }, this.accessToken)) {
                socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                socket.destroy();
                return;
            }

            wss.handleUpgrade(req, socket, head, (ws) => {
                wss.emit('connection', ws, req);
            });
        });

        wss.on('connection', (ws) => this.#attach(ws));

        this.#server = server;
        this.#port = await listen(server, this.port, this.host);
        logger.debug(`反向 WebSocket 监听 ws://${this.host}:${this.#port}${this.path}`);
        return this;
    }

    #attach(ws) {
        const entry = { tracker: new EchoTracker('wsr-'), selfKeys: new Set() };
        this.#clients.set(ws, entry);
        logger.info(`实现端已接入（当前 ${this.#clients.size} 条连接）`);

        ws.on('message', (data, isBinary) => {
            if (isBinary) {
                logger.warn('收到 binary 消息，当前仅支持 JSON');
                return;
            }
            this.#handleMessage(ws, entry, data.toString('utf8'));
        });

        ws.on('close', () => {
            entry.tracker.failAll('实现端连接已关闭');
            this.#clients.delete(ws);
            logger.info(`实现端已断开（剩余 ${this.#clients.size} 条连接）`);
        });

        ws.on('error', (error) => {
            logger.warn(`WebSocket 错误: ${error.message}`);
        });
    }

    #handleMessage(ws, entry, text) {
        let payload;
        try {
            payload = JSON.parse(text);
        } catch {
            logger.warn('收到非 JSON 消息，已忽略');
            return;
        }

        if (payload && typeof payload.echo === 'string' && entry.tracker.settle(payload.echo, payload)) return;

        if (payload && payload.type) {
            const self = payload.self;
            if (self?.platform && self?.user_id !== undefined) {
                entry.selfKeys.add(`${self.platform}:${self.user_id}`);
            }
            this.#onEvent?.(payload);
            return;
        }
        logger.debug('收到无法归类消息，已忽略');
    }

    #pick(self) {
        if (!this.#clients.size) return null;
        if (!self) return this.#clients.entries().next().value ?? null;

        const key = `${self.platform}:${self.user_id}`;
        for (const [ws, entry] of this.#clients) {
            if (entry.selfKeys.has(key)) return [ws, entry];
        }
        return this.#clients.entries().next().value ?? null;
    }

    /**
     * 发送动作请求
     * @param {{ action: string, params?: Record<string, any>, self?: any, timeoutMs?: number }} request
     */
    async send(request) {
        const picked = this.#pick(request.self);
        if (!picked) throw new ActionError('没有可用的实现端连接', RetCode.NETWORK_ERROR);

        const [ws, entry] = picked;
        if (ws.readyState !== WebSocket.OPEN) throw new ActionError('实现端连接未就绪', RetCode.NETWORK_ERROR);

        const { echo, promise } = entry.tracker.create(request.timeoutMs ?? 30_000);
        const payload = { action: request.action, params: request.params ?? {}, echo };
        if (request.self) payload.self = request.self;
        ws.send(JSON.stringify(payload));
        return promise;
    }

    /** 向所有连接广播事件 */
    broadcast(event) {
        const text = JSON.stringify(event);
        for (const ws of this.#clients.keys()) {
            if (ws.readyState === WebSocket.OPEN) ws.send(text);
        }
        return this.#clients.size;
    }

    async stop() {
        for (const [ws, entry] of this.#clients) {
            entry.tracker.failAll('适配器已停止');
            ws.close();
        }
        this.#clients.clear();
        this.#wss?.close();
        this.#wss = null;
        await closeServer(this.#server);
        this.#server = null;
    }
}

export { toAltMessage };
