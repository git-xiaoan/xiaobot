/**
 * 后台任务模块
 *
 * 没有任何消息规则 —— 用来演示一个模块可以只承担后台工作。
 * 它和回复模块共享同一个插件 ID 与同一份配置。
 *
 * 定时器在 `onStart` 里创建（不写在 `super()` 里）：回调在插件自己的线程
 * 执行，`this` 就是插件实例，需要发消息时能直接 `this.bot(accountId)`。
 * 第二个参数用**方法名**，任务定义会落到 `data/timers/example.json`，
 * 暂停、停用乃至进程重启后都能自动还原。插件停用时框架自动取消。
 */
export default {
    title: '定时任务',
    dsc: '演示 cron 与固定间隔任务',

    onStart() {
        this.timers.cron('0 0 8 * * *', 'morning', '早安播报');
        this.timers.interval(60_000, 'heartbeat', '心跳');
    },

    async morning() {
        this.logger.info('早安播报');
    },

    async heartbeat() {
        this.logger.debug('定时心跳');
    },
};
