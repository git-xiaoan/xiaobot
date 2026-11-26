import http from 'node:http';
import { messageOf } from '../../../shared/util.js';
import { logger } from '../../../shared/logger/logger.js';

/**
 * Telegram Webhook 传输
 *
 * Telegram 主动 POST update 到本服务，因此适配器在这里是 HTTP 服务端。
 * 安全：配置了 `secret_token` 时校验 `X-Telegram-Bot-Api-Secret-Token` 头。
 */
export class WebhookTransport {
    #server = null;
    #port;
    #host;
    #path;
    #secretToken;
    #onUpdate = null;

    /**
     * @param {{ host?: string, port?: number, path?: string, secretToken?: string }} [options]
     */
    constructor(options = {}) {
        this.#host = options.host ?? '0.0.0.0';
        this.#port = options.port ?? 0;
        this.#path = normalizeRoutePath(options.path);
        this.#secretToken = options.secretToken ?? '';
    }

    /** 实际监听端口（支持 port=0） */
    get actualPort() {
        return this.#port;
    }

    /** 监听路径 */
    get path() {
        return this.#path;
    }

    /**
     * 启动服务
     * @param {{ onUpdate: (update: any) => void }} handlers
     */
    async start(handlers) {
        this.#onUpdate = handlers.onUpdate;

        const server = http.createServer((req, res) => {
            void this.#handle(req, res).catch((error) => {
                logger.error(`Webhook 处理失败：${messageOf(error)}`);
                if (!res.headersSent) res.writeHead(500).end('internal error');
            });
        });
        this.#server = server;

        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.#port, this.#host, () => {
                server.off('error', reject);
                const info = server.address();
                if (typeof info === 'object' && info) this.#port = info.port;
                resolve();
            });
        });

        logger.debug(`Telegram Webhook 监听 http://${this.#host}:${this.#port}${this.#path}`);
        return this;
    }

    async #handle(req, res) {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

        if (url.pathname !== this.#path) {
            res.writeHead(404).end('Not Found');
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405).end('Method Not Allowed');
            return;
        }
        if (this.#secretToken) {
            const provided = req.headers['x-telegram-bot-api-secret-token'];
            if (provided !== this.#secretToken) {
                res.writeHead(401).end('Unauthorized');
                return;
            }
        }

        let update = null;
        try {
            update = await readJson(req);
        } catch (error) {
            logger.warn(`Webhook 请求体解析失败：${messageOf(error)}`);
            res.writeHead(400).end('Bad Request');
            return;
        }

        if (update) {
            try {
                this.#onUpdate?.(update);
            } catch (error) {
                logger.error(`处理 update 失败：${messageOf(error)}`);
            }
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
    }

    async stop() {
        const server = this.#server;
        this.#server = null;
        if (!server) return;
        await new Promise((resolve) => server.close(() => resolve()));
    }
}

/** 规范化 webhook 路径：确保以 `/` 开头 */
function normalizeRoutePath(route) {
    if (!route) return '/';
    return route.startsWith('/') ? route : `/${route}`;
}

async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 1_000_000) throw new Error('请求体过大');
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return null;
    return JSON.parse(text);
}
