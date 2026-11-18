/**
 * 适配器传输方式
 *
 * 命名以「实现端所在位置」为准：
 * - `ws-client`：实现端提供正向 WS，适配器作为客户端连入
 * - `ws-server`：实现端以反向 WS 连入，适配器作为服务端
 * - `http`：实现端提供 HTTP 动作接口，适配器作为客户端调用并轮询事件
 * - `webhook`：实现端以 HTTP 推送事件，适配器作为服务端
 * - `native`：平台原生 API，无 OneBot Connect 语义
 */
export const Transport = Object.freeze({
    WS_CLIENT: 'ws-client',
    WS_SERVER: 'ws-server',
    HTTP: 'http',
    WEBHOOK: 'webhook',
    NATIVE: 'native',
});
