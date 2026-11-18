/**
 * 读取并解析 JSON 请求体
 * @param {import('node:http').IncomingMessage} req
 * @param {{ limit?: number }} [options]
 */
export async function readJsonBody(req, options = {}) {
    const limit = options.limit ?? 1_000_000;
    const chunks = [];
    let size = 0;

    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new Error('请求体过大');
        chunks.push(chunk);
    }
    if (!chunks.length) return null;

    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return null;
    return JSON.parse(text);
}

/**
 * 发送 JSON 响应
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} payload
 */
export function sendJson(res, status, payload) {
    const text = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
}

/**
 * 监听端口并返回实际地址
 * @param {http.Server} server
 * @param {number} port
 * @param {string} host
 * @returns {Promise<number>}
 */
export function listen(server, port, host) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            const info = server.address();
            resolve(typeof info === 'object' && info ? info.port : port);
        });
    });
}

/**
 * 关闭 HTTP 服务
 * @param {http.Server | null} server
 */
export async function closeServer(server) {
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve()));
}
