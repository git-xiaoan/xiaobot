/**
 * Worker 侧插件运行时（框架侧）
 *
 * 这里只有管道：收宿主消息按 `kind` 转给 SDK 运行时、`rpc()` 把请求送出去、
 * 把日志写入端接到 `postMessage`（含 `console.*` 接管）。
 * 「插件怎么写、有哪些能力」全在 `sdk/runtime/`。
 */

import { parentPort } from 'node:worker_threads';
import { logger } from '../../shared/logger/logger.js';
import { createRuntime } from '../../../sdk/runtime/context.js';

// 线程内没有 log4js：把写入端接到 postMessage，内容带到主线程统一输出
logger.use({
    write: (level, message, options) =>
        parentPort.postMessage({ kind: 'log', level, message, file: options?.file !== false }),
});

/**
 * 接管 `console.*`
 *
 * 插件的 `console.log` 默认直写 stdout、绕过日志器，这里汇入日志器
 * （`log` → info、`error` → error）。`console` 是任意代码在写，
 * 所以由框架补插件 ID 前缀；插件自己用 `logger` 写的内容不经此处。
 */
const CONSOLE_LEVELS = Object.freeze({
    log: 'info',
    info: 'info',
    debug: 'debug',
    trace: 'trace',
    warn: 'warn',
    error: 'error',
});

/** 插件 ID：`load` 时赋值，给 console 输出补归属前缀 */
let currentPluginId = '';

for (const [name, level] of Object.entries(CONSOLE_LEVELS)) {
    console[name] = (...args) => {
        const text = args.map(stringifyArg).join(' ');
        logger[level](currentPluginId ? `${currentPluginId} ${text}` : text);
    };
}

/** console 参数转文本（对象走 JSON，其余 String） */
function stringifyArg(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack ?? value.message;
    if (value === null || value === undefined) return String(value);
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch {
            return String(value);
        }
    }
    return String(value);
}

let seq = 0;
/** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
const pending = new Map();

/**
 * 向宿主请求能力
 *
 * @param {string} method 见 host.js 的 `#handleRpc`
 * @param {Record<string, any>} [args]
 * @param {number} [timeoutMs]
 */
function rpc(method, args = {}, timeoutMs = 30_000) {
    const requestId = ++seq;
    const promise = new Promise((resolve, reject) => {
        const timer =
            timeoutMs > 0
                ? setTimeout(() => {
                      pending.delete(requestId);
                      reject(new Error(`RPC 超时: ${method}`));
                  }, timeoutMs)
                : null;
        pending.set(requestId, { resolve, reject, timer });
    });
    parentPort.postMessage({ kind: 'rpc', requestId, method, args });
    return promise;
}

/** 宿主回执 → 兑现对应的 Promise */
function settle(message) {
    const entry = pending.get(message.requestId);
    if (!entry) return;
    pending.delete(message.requestId);
    if (entry.timer) clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.value);
    else entry.reject(new Error(message.error ?? 'RPC 失败'));
}

const runtime = createRuntime({
    rpc,
    post: (message) => parentPort.postMessage(message),
});

function formatError(error) {
    if (typeof error === 'string') return error;
    if (error instanceof Error) return error.message;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

/** 生命周期调用：结果包成 `result` 回执 */
async function handleCall(message) {
    const { id, method, payload } = message;
    try {
        const value = await runLifecycle(method, payload ?? {});
        parentPort.postMessage({ kind: 'result', id, ok: true, value });
    } catch (error) {
        parentPort.postMessage({ kind: 'result', id, ok: false, error: formatError(error) });
    }
}

function runLifecycle(method, payload) {
    switch (method) {
        case 'load':
            // 记下插件 ID，给 console 输出补前缀
            currentPluginId = payload?.pluginId ?? '';
            return runtime.load(payload);
        case 'setup':
            return runtime.setup(payload);
        case 'start':
            return runtime.start(payload);
        case 'stop':
            return runtime.stop();
        case 'dispose':
            return runtime.dispose();
        case 'trigger':
            // 框架已匹配完成，执行对应规则并把「要不要继续传递」回传
            return runtime.fireTrigger(payload);
        default:
            throw new Error(`未知的生命周期方法: ${method}`);
    }
}

parentPort.on('message', (message) => {
    if (!message || typeof message !== 'object') return;

    switch (message.kind) {
        case 'call':
            void handleCall(message);
            break;
        case 'enabled':
            runtime.setEnabled(message.value);
            break;
        case 'pause':
            void runtime.pause();
            break;
        case 'resume':
            // onResume 与定时任务都就绪后才回报，宿主据此开闸
            void runtime.resume().then(() => parentPort.postMessage({ kind: 'resumed' }));
            break;
        case 'service-req':
            void runtime.serviceRequest(message);
            break;
        case 'rpc-result':
            settle(message);
            break;
        default:
            break;
    }
});
