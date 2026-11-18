/**
 * Mock 适配器常量
 *
 * Mock 模拟的是一个「功能完整的 OneBot v11 实现」，
 * 因此在 v12 标准动作之外，还声明了一批 `qq.*` 扩展动作，
 * 对应 v11 里 v12 没有标准对应的能力（禁言、名片、处理请求等）。
 */

/** v12 标准动作 */
export const STANDARD_ACTIONS = [
    'send_message',
    'delete_message',
    'get_self_info',
    'get_user_info',
    'get_friend_list',
    'get_group_info',
    'get_group_list',
    'get_group_member_info',
    'get_group_member_list',
    'set_group_name',
    'leave_group',
];

/** v11 有、v12 无标准对应的能力，统一走扩展动作 */
const EXTENSION_ACTIONS = [
    'qq.get_msg',
    'qq.get_group_notice',
    'qq.send_group_notice',
    'qq.delete_group_notice',
    'qq.set_group_card',
    'qq.set_group_admin',
    'qq.set_group_ban',
    'qq.set_group_whole_ban',
    'qq.set_group_kick',
    'qq.set_friend_add_request',
    'qq.set_group_add_request',
    'qq.send_like',
];

/** 全部动作 */
export const MOCK_ACTIONS = [...STANDARD_ACTIONS, ...EXTENSION_ACTIONS];

/** 支持的消息段：mock 不校验，全部放行 */
export const MOCK_SEGMENTS = ['*'];

/** 默认模拟好友 */
export const DEFAULT_FRIENDS = [
    { user_id: '20001', nickname: '小明', remark: '' },
    { user_id: '20002', nickname: '小红', remark: '' },
];

/** 默认模拟群 */
export const DEFAULT_GROUPS = [
    {
        group_id: '10001',
        group_name: '示例群',
        members: [
            { user_id: '20001', nickname: '小明', card: '', role: 'member' },
            { user_id: '20002', nickname: '小红', card: '', role: 'admin' },
            { user_id: '20003', nickname: '小刚', card: '刚哥', role: 'member' },
        ],
    },
    {
        group_id: '10002',
        group_name: '测试群',
        members: [{ user_id: '20001', nickname: '小明', card: '', role: 'owner' }],
    },
];
