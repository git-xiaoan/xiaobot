import http from 'node:http';
import { messageOf } from '../../../shared/util.js';
import { checkAuth, authHeaders } from '../../shared/auth.js';
import { closeServer, listen, readJsonBody, sendJson } from '../../shared/http-server.js';
import { ActionError } from '../../../shared/errors.js';
import { RetCode } from '../../../shared/retcode.js';
import { logger } from '../../../shared/logger/logger.js';

/**
 * HTTP Webhook 传输（实现端推事件给我们，我们作为服务端）
 *
 * 事件：实现端 POST 到我们，响应体可携带动作请求列表。
 * 动作：
 * - 配置了 `action_url` 时直接 POST（推荐，OneBot 允许实现端同时提供 HTTP 接口）
 * - 否则排队，附在下一个事件的响应体中（规范允许，但受事件频率限制）
 */
export class WebhookTransport {
    #server = null;
    /** @type {Array<{ action: string, params: Record<string, any> }>} */
    #queue = [];
    #onEvent = null;
    #port;

    constructor(options) {
        this.host = options.host ?? '0.0.0.0';
        this.port = options.port ?? 0;
        this.path = options.path ?? '/';
        this.accessToken = options.accessToken ?? '';
        this.actionUrl = options.action_url ?? '';
        this.queueLimit = options.queue_limit ?? 100;
        this.onebotVersion = options.onebotVersion ?? '12';
        this.impl = options.impl ?? '';
        this.#port = this.port;
    }

    /** 实际监听端口 */
    get actualPort() {
        return this.#port;
    }

    /** 是否具备直接的动作响应通道（未配置 action_url 时只能排队） */
    get supportsQuery() {
        return Boolean(this.actionUrl);
    }

    /**
     * 启动
     * @param {{ onEvent: (event: any) => void }} handlers
     */
    async start(handlers) {
        this.#onEvent = handlers.onEvent;

        const server = http.createServer((req, res) => {
            void this.#handle(req, res).catch((error) => {
                logger.error(`Webhook 处理失败: ${messageOf(error)}`);
                if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
            });
        });

        this.#server = server;
        this.#port = await listen(server, this.port, this.host);
        logger.debug(`Webhook 监听 http://${this.host}:${this.#port}${this.path}`);
        return this;
    }

    async #handle(req, res) {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

        if (url.pathname !== this.path) {
            res.writeHead(404).end('Not Found');
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405).end('Method Not Allowed');
            return;
        }
        if (!checkAuth({ headers: req.headers, query: url.searchParams }, this.accessToken)) {
            res.writeHead(401).end('Unauthorized');
            return;
        }

        let payload;
        try {
            payload = await readJsonBody(req);
        } catch (error) {
            res.writeHead(400).end('Bad Request');
            logger.warn(`Webhook 请求体解析失败: ${messageOf(error)}`);
            return;
        }

        if (payload && payload.type) {
            this.#onEvent?.(payload);
        }

        const actions = this.#takeQueued();
        if (!actions.length) {
            res.writeHead(204).end();
            return;
        }
        sendJson(res, 200, actions);
    }

    #takeQueued() {
        if (!this.#queue.length) return [];
        const actions = this.#queue;
        this.#queue = [];
        return actions;
    }

    /**
     * 发送动作
     * @param {{ action: string, params?: Record<string, any>, self?: any, timeoutMs?: number }} request
     */
    async send(request) {
        if (this.actionUrl) return this.#sendHttp(request);

        if (this.#queue.length >= this.queueLimit) {
            throw new ActionError('Webhook 动作队列已满', RetCode.NETWORK_ERROR);
        }
        const payload = { action: request.action, params: request.params ?? {} };
        if (request.self) payload.self = request.self;
        this.#queue.push(payload);
        logger.debug(`动作 ${request.action} 已入队，等待下一次事件推送回传`);
        return { status: 'ok', retcode: 0, data: { queued: true }, message: '' };
    }

    async #sendHttp(request) {
        const payload = { action: request.action, params: request.params ?? {} };
        if (request.self) payload.self = request.self;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 30_000);
        timer.unref?.();

        try {
            const response = await fetch(this.actionUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...authHeaders(this.accessToken, this.onebotVersion, this.impl),
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
            if (!response.ok) throw new ActionError(`HTTP ${response.status}`, RetCode.NETWORK_ERROR);
            const text = await response.text();
            if (!text.trim()) return { status: 'ok', retcode: 0, data: null, message: '' };
            return JSON.parse(text);
        } catch (error) {
            if (error instanceof ActionError) throw error;
            throw new ActionError(`Webhook 动作请求失败: ${messageOf(error)}`, RetCode.NETWORK_ERROR);
        } finally {
            clearTimeout(timer);
        }
    }

    async stop() {
        this.#queue = [];
        await closeServer(this.#server);
        this.#server = null;
    }
}
