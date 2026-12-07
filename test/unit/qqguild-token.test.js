import test from 'node:test';
import assert from 'node:assert/strict';
import { QqGuildRest } from '../../src/adapters/qqguild/rest.js';
import { logger } from '../../src/shared/logger/logger.js';

test.before(() => logger.use({ write: () => {} }));

/** 起一个只返回 token 的假服务 */
async function withTokenServer(payload, fn) {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        return await fn(`http://127.0.0.1:${port}/token`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test('有效期很短时不把缓存期拉长到 60 秒', async () => {
    // expires_in=30：缓存期应为 0（每次都刷新），而不是 60 秒
    await withTokenServer({ access_token: 'short-lived', expires_in: 30 }, async (tokenUrl) => {
        const rest = new QqGuildRest({ appId: 'a', secret: 's', tokenUrl, apiBase: 'http://127.0.0.1:1' });
        assert.equal(await rest.ensureToken(), 'short-lived');
        // 第二次仍应重新取（缓存期已过）
        assert.equal(await rest.ensureToken(), 'short-lived');
    });
});

test('正常有效期会被缓存，不重复请求', async () => {
    let calls = 0;
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
        calls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'long-lived', expires_in: 7200 }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        const rest = new QqGuildRest({
            appId: 'a',
            secret: 's',
            tokenUrl: `http://127.0.0.1:${port}/token`,
            apiBase: 'http://127.0.0.1:1',
        });
        const first = await rest.ensureToken();
        const second = await rest.ensureToken();
        assert.equal(first, 'long-lived');
        assert.equal(second, 'long-lived');
        assert.equal(calls, 1, '仍在有效期内，不该重复取');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('并发取值只发一次请求', async () => {
    let calls = 0;
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
        calls += 1;
        setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'concurrent', expires_in: 7200 }));
        }, 20);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        const rest = new QqGuildRest({
            appId: 'a',
            secret: 's',
            tokenUrl: `http://127.0.0.1:${port}/token`,
            apiBase: 'http://127.0.0.1:1',
        });
        const tokens = await Promise.all([rest.ensureToken(), rest.ensureToken(), rest.ensureToken()]);
        assert.deepEqual(tokens, ['concurrent', 'concurrent', 'concurrent']);
        assert.equal(calls, 1, '并发应复用同一个进行中的请求');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
