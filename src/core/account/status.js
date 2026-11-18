/**
 * 账号状态机
 *
 * registered → online / degraded → offline
 *
 * 只保留真实会被设置的状态：适配器上线标 online；适配器能列出自己的身份、
 * 但查不到该账号（或查询本身失败）标 offline / degraded。
 */
export const AccountStatus = Object.freeze({
    REGISTERED: 'registered',
    ONLINE: 'online',
    DEGRADED: 'degraded',
    OFFLINE: 'offline',
});

/** 全部合法状态，供校验使用 */
export const ALL_ACCOUNT_STATUS = new Set(Object.values(AccountStatus));
