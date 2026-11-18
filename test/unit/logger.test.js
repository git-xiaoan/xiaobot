import test from 'node:test';
import assert from 'node:assert/strict';
import { logger } from '../../src/shared/logger/logger.js';

/** 接管写入端，返回收集到的行 */
function capture() {
    const lines = [];
    logger.use({ write: (level, message) => lines.push({ level, message }) });
    return lines;
}

// 用例结束后摘掉写入端，避免影响同进程内的其它文件
test.after(() => logger.use({ write: () => {} }));

test('各级别按原名透传，内容原样输出', () => {
    const lines = capture();
    logger.trace('t');
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    logger.fatal('f');

    assert.deepEqual(
        lines.map((line) => line.level),
        ['trace', 'debug', 'info', 'warn', 'error', 'fatal']
    );
    assert.deepEqual(
        lines.map((line) => line.message),
        ['t', 'd', 'i', 'w', 'e', 'f']
    );
});

test('log 是 info 的别名', () => {
    const lines = capture();
    logger.log('x');
    assert.deepEqual(lines, [{ level: 'info', message: 'x' }]);
});

test('Error 取堆栈，对象 JSON 化，数组以空格连接', () => {
    const lines = capture();
    logger.error(new Error('boom'));
    logger.info({ a: 1 });
    logger.info(['x', 1, null]);

    assert.match(lines[0].message, /boom/, 'Error 至少带上 message');
    assert.equal(lines[1].message, '{"a":1}');
    assert.equal(lines[2].message, 'x 1 null');
});

test('多参数与 console 同签名：按空格连接', () => {
    const lines = capture();
    logger.info('[Mcp]', '已连接', { tools: 12 });

    assert.deepEqual(lines, [{ level: 'info', message: '[Mcp] 已连接 {"tools":12}' }]);
});

test('写入端必须是带 write 的对象', () => {
    assert.throws(() => logger.use(null), TypeError);
    assert.throws(() => logger.use({}), TypeError);
});
