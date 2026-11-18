import { createMockAdapter } from './mock/index.js';
import { createOneBot12Adapter } from './onebot12/index.js';
import { createOneBot11Adapter } from './onebot11/index.js';
import { createTelegramAdapter } from './telegram/index.js';
import { createDiscordAdapter } from './discord/index.js';
import { createQqGuildAdapter } from './qqguild/index.js';

/**
 * 注册内置适配器
 *
 * 一种外部协议 = 一个适配器，全部使用同一套注册契约：
 * `registry.register(type, factory)`，配置里通过 `adapters.<id>.type` 引用。
 *
 * @param {import('../core/adapter/registry.js').AdapterRegistry} registry
 */
export function registerBuiltinAdapters(registry) {
    registry.register('mock', createMockAdapter);
    registry.register('onebot12', createOneBot12Adapter);
    registry.register('onebot11', createOneBot11Adapter);
    registry.register('telegram', createTelegramAdapter);
    registry.register('discord', createDiscordAdapter);
    registry.register('qqguild', createQqGuildAdapter);
    return registry;
}
