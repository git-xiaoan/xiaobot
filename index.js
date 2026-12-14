#!/usr/bin/env node
import { config } from './src/core/config/config.js';
import { logmanager } from './src/shared/logger/manager.js';
import { logger } from './src/shared/logger/logger.js';
import { AdapterRegistry } from './src/core/adapter/registry.js';
import { registerBuiltinAdapters } from './src/adapters/index.js';
import { App } from './src/app.js';
import { Instance } from './src/shared/instance.js';
import { clearReady, markReady } from './src/shared/ready.js';
import { announceBootResult, readBootRecord } from './src/shared/updateboot.js';
import { announceOnline } from './src/shared/welcome.js';
import { Bot } from './src/core/account/bot.js';
import { exit, install } from './src/shared/lifecycle.js';

// 读配置：默认层 + 用户层合并、校验，失败时回退默认值
await config.load();

// 初始化日志
logmanager.load(config.kernel.logLevel, config.kernel.logKeepDays);

// 单实例：无条件终止所有同类旧进程，避免重复抢账号 / 重复处理消息
const instance = new Instance();
await instance.acquire();

// 登记内置适配器：type → 工厂
const registry = registerBuiltinAdapters(new AdapterRegistry());

// 装配应用（构造只搭骨架，不联网）
// 启动日志顺序：配置 → 适配器实例 → 适配器连接 → 启动完毕 → 插件加载 → 插件启动
const app = new App({ config, registry });

// 退出时做什么只有入口知道：先停业务，再释放单实例锁，最后关日志。
// 顺序不能反 —— 锁释放晚了，新进程启动时会把本进程当成同类实例去清理。
install(async () => {
    await app.stop();
    instance.release();
    await logmanager.close();
});

// 信号处理器在启动之前就注册：启动期内按 Ctrl+C 同样要走完整清理，
// 否则适配器与插件线程不会被断开，单实例锁也留在磁盘上
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => void exit(`收到 ${signal}，正在退出…`));
}

// pm2 的优雅停机：启动时带 `--shutdown-with-message`（或 `shutdown_with_message: true`）
// 就不发信号，而是投一条 shutdown 消息。子进程先断连接再退出，
// 新进程接手时不会再撞上「旧进程还占着 OneBot 连接」的窗口。
// pm2 7 的 fork 模式发的是字符串 `'shutdown'`（不经过 ProcessContainer 包装），
// 旧版/集群模式发的是 `{ topic: 'shutdown' }`：两种形态都要认，
// 否则只能等 `kill_timeout` 到期被 SIGKILL —— 跳过清理，重启也多等 10 秒。
process.on('message', (msg) => {
    if (msg === 'shutdown' || msg?.topic === 'shutdown') void exit('收到 pm2 停机指令，正在退出…');
});

// 启动：先装框架与适配器，最后加载插件；失败即非 0 退出
try {
    await app.start();
    // 就绪标记：重启助手据此判断新进程「真的起来了」，而不是只看进程还活着
    markReady({ version: app.version });

    const botOf = (accountId) =>
        app.accounts.get(accountId)
            ? new Bot({ accountId, dispatcher: app.dispatcher, accounts: app.accounts, origin: 'Command' })
            : null;

    // 记录必须在播报前读：播报后留言条即被删除
    const record = readBootRecord();
    // 若本次是 /update 或 /restart 拉起的，回到触发位置播报（记录读完即删，只播一次）
    await announceBootResult({ logger, botOf });

    // 更新重启已有自己的播报，不再重复发上线通知
    if (!record || Number(record.commits) <= 0) {
        // 不 await：发送慢或不通不应拖住启动
        void announceOnline({ logger, accounts: app.accounts.list(), botOf, version: app.version }).catch((error) =>
            logger.warn(`上线通知发送失败: ${error instanceof Error ? error.message : error}`)
        );
    }
} catch (error) {
    logger.error(`启动失败: ${error instanceof Error ? error.message : error}`);
    clearReady();
    await exit('启动失败，正在退出', 1);
}

// 保持事件循环不退出，真正的退出由信号处理器负责
await new Promise(() => {});
