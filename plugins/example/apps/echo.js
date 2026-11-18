/**
 * 回复模块
 *
 * 收到文本指令后回复消息。它和定时任务模块共用同一个插件 ID 与同一份配置
 * （`config/example/`）。
 *
 * 业务方法是扁平声明的：元数据字段之外的函数会被 `bind` 到插件实例，
 * 因此 `fnc` 既可以指向这里的 `echo`，也可以指向插件类上的同名方法。
 */
export default {
    title: '消息回复',
    dsc: '收到指令后回复消息',
    event: 'message',
    priority: 5000,

    rules: [
        // 前缀指令：/echo 内容、/回声 内容
        { reg: '^/(?:echo|回声)\\s*([\\s\\S]*)$', fnc: 'echo' },
        { reg: '^/ping$', fnc: 'ping' },

        // 字面量指令
        { reg: '^#时间$', fnc: 'time' },
        { reg: '^#帮助$', fnc: 'help' },
    ],

    // 包内默认配置 → config/example/settings.yaml（首次启动拷贝）
    configs: [{ source: 'config/default.yaml', target: 'settings.yaml' }],

    async echo(e) {
        await e.reply(`${this.prefix()}${e.match[1]}`);
    },

    async ping(e) {
        await e.reply(`${this.prefix()}pong`);
    },

    async time(e) {
        await e.reply(`${this.prefix()}${new Date().toLocaleString('zh-CN')}`);
    },

    async help(e) {
        await e.reply(['可用指令：', '· /echo <内容>', '· /ping', '· #时间', '· #帮助'].join('\n'));
    },

    /** 配置里的回复前缀，留空则不加 */
    prefix() {
        return this.configs?.get('settings', 'replyPrefix', '') ?? '';
    },
};
