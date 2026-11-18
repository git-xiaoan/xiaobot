/**
 * OneBot v12 动作返回码
 *
 * 见 https://12.onebot.dev/connect/data-protocol/action-response/
 * 4xxxx / 5xxxx 为保留段，框架内不得使用。
 *
 * 码表按协议完整保留，部分码位框架自身不产出。
 */
export const RetCode = Object.freeze({
    OK: 0,

    // 1xxxx 动作请求错误（Request Error）
    BAD_REQUEST: 10001,
    UNSUPPORTED_ACTION: 10002,
    BAD_PARAM: 10003,
    UNSUPPORTED_PARAM: 10004,
    UNSUPPORTED_SEGMENT: 10005,
    BAD_SEGMENT_DATA: 10006,
    UNSUPPORTED_SEGMENT_DATA: 10007,

    // 101xx 账号错误
    WHO_AM_I: 10101,
    UNKNOWN_SELF: 10102,

    // 2xxxx 动作处理器错误（Handler Error）
    BAD_HANDLER: 20001,
    INTERNAL_HANDLER_ERROR: 20002,

    // 3xxxx 动作执行错误（Execution Error）
    DATABASE_ERROR: 31000,
    FILESYSTEM_ERROR: 32000,
    NETWORK_ERROR: 33000,
    PLATFORM_ERROR: 34000,
    LOGIC_ERROR: 35000,
});
