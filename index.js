#!/usr/bin/env node
import { config } from './src/core/config/config.js';
import { logmanager } from './src/shared/logger/manager.js';
import { logger } from './src/shared/logger/logger.js';
import { AdapterRegistry } from './src/core/adapter/registry.js';
import { registerBuiltinAdapters } from './src/adapters/index.js';
import { App } from './src/app.js';
import { Instance } from './src/shared/instance.js';

// 读配置：默认层 + 用户层合并、校验，失败时回退默认值
await config.load();

// 初始化日志
logmanager.load(config.kernel.logLevel);

// 单实例：无条件终止所有同类旧进程，避免重复抢账号 / 重复处理消息
const instance = new Instance();
await instance.acquire();

// 登记内置适配器：type → 工厂
const registry = registerBuiltinAdapters(new AdapterRegistry());

// 装配应用（构造只搭骨架，不联网）
// 启动日志顺序：配置 → 适配器实例 → 适配器连接 → 启动完毕 → 插件加载 → 插件启动
const app = new App({ config, registry });

// 启动：先装框架与适配器，最后加载插件；失败即非 0 退出
try {
    await app.start();
} catch (error) {
    logger.error(`启动失败: ${error instanceof Error ? error.message : error}`);
    instance.release();
    await logmanager.close();
    process.exit(1);
}

// 等待退出信号：先停业务，再关日志
await waitForShutdown(async () => {
    await app.stop();
    instance.release();
    await logmanager.close();
});

/**
 * 等待退出信号
 *
 * 收到 SIGINT / SIGTERM 后执行一次 `cleanup` 并退出。
 *
 * @param {() => Promise<void>} cleanup
 */
async function waitForShutdown(cleanup) {
    let running = false; // 只清理一次
    const shutdown = async (signal) => {
        if (running) return;
        running = true;
        logger.info(`收到 ${signal}，正在退出…`);
        try {
            await cleanup();
        } finally {
            process.exit(0);
        }
    };

    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, () => void shutdown(signal));
    }

    // 保持事件循环不退出，真正的退出由信号处理器负责
    await new Promise(() => {});
}
