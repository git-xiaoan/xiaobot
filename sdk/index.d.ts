/**
 * xiaobot 插件 SDK 类型声明
 *
 * 纯类型文件，零运行时开销。作用是让插件作者在 `this.ctx.` / `this.configs.`
 * 以及 `import { … } from 'xiaobot/sdk'` 上拿到补全与跳转 —— 实现仍在内核里，
 * 这里只描述契约。
 *
 * **必须是 `index.d.ts`**：同目录同名时它优先于 `index.js` 作为类型来源。
 * 若叫 `types.d.ts`，`sdk/index.js` 里那堆 `export { x } from './y.js'` 转发
 * 就会顺着链子去读 `y.js` 的 JSDoc（多是 `any`），这里的声明一律不生效。
 */

// ── 全局路径 ────────────────────────────────────────────────

/**
 * 全局路径
 *
 * 硬编码不可配：目录布局一旦可配，就会出现「配置写错一个路径，数据写到别处」的事故。
 * `ctx.paths` 与 `import { paths } from 'xiaobot/sdk'` 返回的是同一个冻结对象。
 */
export interface Paths {
    /** 项目根 */
    readonly root: string;
    /** `<root>/resources/config/`，随代码分发的默认配置层 */
    readonly defaultsDir: string;
    /** `<root>/config/`，用户配置层；插件数据在 `<此目录>/<插件ID>/` */
    readonly configDir: string;
    /** `<root>/data/`，插件数据与账号状态；插件数据在 `<此目录>/<插件ID>/` */
    readonly dataDir: string;
    /** `<root>/data/logs/` */
    readonly logsDir: string;
    /** `<root>/temp/`，可随时清空 */
    readonly tempDir: string;
    /** `<root>/plugins/`，插件包目录 */
    readonly pluginsDir: string;
    /** `<root>/package.json` */
    readonly packageFile: string;
}

/** 全局路径（冻结对象），与 `ctx.paths` 是同一个 */
export const paths: Paths;

// ── 消息段 ───────────────────────────────────────────────────

/**
 * 消息段。`type` 是段类型，`data` 由各段自行定义
 *
 * 入站媒体（image / voice / video / file）的 `data` 里框架会额外写入：
 * - `file_path`：本地缓存副本的绝对路径（可能不存在，也可能已被 LRU 修剪删除）
 * - `file_size`：字节数
 *
 * 读媒体优先用 `file_path`，不必再下载一次。`file_id` 等是实现端原值。
 */
export interface MessageSegment {
    type: string;
    data: Record<string, unknown>;
}

/**
 * 消息段构造器，通过 `import { seg } from 'xiaobot/sdk'` 获得
 *
 * 文件类构造器（image / voice / audio / video / file）的入参统一归一成
 * `data.file_id`：字符串原样、Buffer 转 `base64://`、对象透传。
 */
export interface SegmentBuilder {
    text(text: string): MessageSegment;
    image(input: string | Record<string, any>): MessageSegment;
    voice(input: string | Record<string, any>): MessageSegment;
    audio(input: string | Record<string, any>): MessageSegment;
    video(input: string | Record<string, any>): MessageSegment;
    file(input: string | Record<string, any>): MessageSegment;
    mention(userId: string | number): MessageSegment;
    mentionAll(): MessageSegment;
    reply(messageId: string, userId?: string | number): MessageSegment;
    [name: string]: (...args: any[]) => MessageSegment;
}

/** 消息段构造器实例，与 `ctx.seg` 是同一个 */
export const seg: SegmentBuilder;

// ── 账号 ─────────────────────────────────────────────────────

/** 账号快照（跨线程传的是纯数据，不是活的 Account 实例） */
export interface AccountSnapshot {
    id: string;
    self: { platform: string; user_id: string };
    adapterId: string;
    /** 连接标识：`<adapterId>-<platform>-<user_id>`，仅用于展示与排查 */
    connectionId: string | null;
    /** `registered` | `online` | `degraded` | `offline` */
    status: string;
    /** `status` 的派生值：online / degraded 为真 */
    online: boolean;
    /** 状态的短句原因，如「连接已断开」 */
    reason: string;
    features: Record<string, unknown>;
    /** `qps` / `min_interval`，未配置时为空对象 */
    limits: Record<string, number>;
    /** 能触发内核指令的 user_id；事件路径上判主人用 `e.isOwner()` */
    owners: string[];
    /** 最近一次状态变更时间（毫秒） */
    updatedAt: number;
}

/** 动作响应（OneBot v12） */
export interface ActionResponse<T = unknown> {
    status: 'ok' | 'failed';
    retcode: number;
    data: T;
    message: string;
    echo?: string;
}

/** 动作目标 */
export interface MessageTarget {
    detail_type: 'private' | 'group' | 'channel';
    user_id?: string;
    group_id?: string;
    guild_id?: string;
    channel_id?: string;
}

/** Bot 门面：动作名收敛器，见 `docs/architecture.md` 出站链路 */
export interface Bot {
    readonly accountId: string;
    readonly self: { platform: string; user_id: string } | null;
    readonly account: AccountSnapshot | null;
    /** 适配器声明的平台特性，已被账号级 `features` 覆盖 */
    readonly features: Record<string, unknown>;

    /** 原始调用，返回响应对象（可能 status=failed）；`silent` 时不写出站日志 */
    call(action: string, params?: Record<string, unknown>, options?: { silent?: boolean }): Promise<ActionResponse>;
    /** 失败直接抛 ActionError，返回 data */
    callOrThrow<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T>;
    /** 扩展动作，名字必须带 `prefix.` */
    callExtension(action: string, params?: Record<string, unknown>): Promise<ActionResponse>;

    send(target: MessageTarget, message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
    sendPrivate(userId: string | number, message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
    sendGroup(groupId: string | number, message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
    sendChannel(
        guildId: string | number | null,
        channelId: string | number,
        message: unknown,
        options?: { silent?: boolean }
    ): Promise<ActionResponse>;
    deleteMessage(messageId: string): Promise<ActionResponse>;

    getSelfInfo(): Promise<unknown>;
    getUserInfo(userId: string | number): Promise<unknown>;
    getGroupList(): Promise<unknown>;
    getGroupMemberList(groupId: string | number): Promise<unknown>;
    getFriendList(): Promise<unknown>;
}

// ── 事件 ─────────────────────────────────────────────────────

export interface EventMeta {
    adapterId?: string;
    connectionId?: string;
}

/** 适配器产出的原始 v12 事件 */
export interface RawEvent {
    id: string;
    time: number;
    type: 'meta' | 'message' | 'notice' | 'request';
    detail_type: string;
    sub_type?: string;
    self?: { platform: string; user_id: string };
    user_id?: string;
    group_id?: string;
    channel_id?: string;
    guild_id?: string;
    message_id?: string;
    message?: MessageSegment[];
    alt_message?: string;
    [key: string]: unknown;
}

/**
 * 会话
 *
 * `key` 是跨平台唯一的会话标识（`group-qq-123` 这类），可直接做存储键与文件名。
 * 不含机器人身份：同一个群里两个机器人算同一个会话。
 * `bot` 为 `null` 表示没有匹配的账号，不做任何回退。
 *
 * 标识的推导 / 解析 / 构造是静态方法，与实例无关。
 */
export class Session {
    constructor(
        descriptor: {
            key: string;
            scope: 'group' | 'channel' | 'private';
            platform: string;
            id: string;
            guildId: string | null;
        },
        binding?: { bot?: Bot | null; accountId?: string | null }
    );

    /** 从事件推导会话标识；平台名或原生 ID 不合规范时返回 `null` */
    static keyOf(event: RawEvent): string | null;
    /** 解析会话标识；无法解析时返回 `null` */
    static parse(key: string): {
        key: string;
        scope: 'group' | 'channel' | 'private';
        platform: string;
        id: string;
        guildId: string | null;
    } | null;
    /** 由结构化字段构造会话标识；参数不合法时返回 `null` */
    static build(spec: {
        scope: 'group' | 'channel' | 'private';
        platform: string;
        id: string | number;
        guildId?: string | number | null;
    }): string | null;
    /** 私聊会话标识（`private-<平台>-<用户ID>`）；参数不合法时返回 `null` */
    static privateOf(platform: string, userId: string | number | null | undefined): string | null;

    readonly key: string;
    readonly scope: 'group' | 'channel' | 'private';
    readonly platform: string;
    /** 群号 / 频道号 / 好友号 */
    readonly id: string;
    /** 仅频道有；无 guild 概念时为 `null` */
    readonly guildId: string | null;
    readonly accountId: string | null;
    readonly bot: Bot | null;
    readonly available: boolean;
    /** 账号不可用时抛错，不静默换号 */
    send(message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
}

/**
 * 事件对象 `e`
 *
 * 无状态、一次性：生命周期等于一次插件调用，不承载跨事件数据。
 */
export interface Event {
    /** 原始 v12 事件 */
    readonly raw: RawEvent;
    readonly meta: EventMeta;
    readonly bot: Bot | null;
    readonly account: AccountSnapshot | null;

    readonly id: string;
    readonly time: number;
    readonly type: string;
    readonly detailType: string;
    readonly subType: string;
    readonly self: { platform: string; user_id: string } | null;
    readonly userId: string | null;
    /**
     * 本事件用户的私聊会话标识（`private-<平台>-<用户ID>`）
     *
     * 等价于 `Session.privateOf(e.self.platform, e.userId)`；
     * 平台或用户 ID 不合规范时返回 `null`。
     */
    readonly privateKey: string | null;
    /**
     * 发送者是否为该机器人账号的主人
     *
     * 主人名单跟着账号走（`config/accounts.yaml` 的 `owner`），与内核指令判定同口径。
     * `userId` 缺省取本条事件的发送者。
     */
    isOwner(userId?: string | number | null): boolean;
    readonly groupId: string | null;
    readonly channelId: string | null;
    readonly guildId: string | null;
    readonly messageId: string | null;

    readonly message: MessageSegment[];
    /** 全部 text 段拼接（不是只取首段） */
    readonly text: string;
    readonly msg: string;
    readonly alt: string;
    readonly isMentioned: boolean;
    readonly isPrivate: boolean;
    readonly isGroup: boolean;
    readonly isChannel: boolean;
    /** 本次事件所属会话；元事件等不属于任何会话时为 `null` */
    readonly session: Session | null;
    /**
     * 回复目标
     *
     * 按实际存在的会话 ID 推导；三者都没有时为 `null`（这类事件无法回复）。
     */
    readonly replyTarget: MessageTarget | null;

    /** 命中规则时由 RuleTable 挂上 */
    match?: RegExpExecArray;
    args?: Record<string, string>;
    matched?: string;

    /** `silent` 为真时不写出站日志（`/log` 这类「输出就是日志」的回复用） */
    reply(message: unknown, options?: { quote?: boolean; silent?: boolean }): Promise<ActionResponse>;
    send(target: MessageTarget, message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
    sendPrivate(userId: string | number, message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
    sendGroup(groupId: string | number, message: unknown, options?: { silent?: boolean }): Promise<ActionResponse>;
    recall(messageId?: string): Promise<ActionResponse | null>;

    getUser(userId: string | number): Promise<unknown>;
    getGroup(groupId: string | number): Promise<unknown>;
    getGroupMember(groupId: string | number, userId: string | number): Promise<unknown>;
}

/**
 * 单个 JSON 数据文件句柄
 *
 * 文件落在插件数据目录 `data/<插件ID>/<name>.json`，各自独立：
 * 改一个文件不会重写其它文件，人工排查时也能按文件定位。
 *
 * 写入自带三条保证：
 * - **原子落盘**：先写 `.tmp` 再 rename，中断不会留下半个 JSON；
 * - **损坏保护**：解析失败时拒绝覆盖，原文件保留供人工排查（`corrupted` 为 `true`）；
 * - **快照隔离**：`read()` 返回副本；`write()` / `update()` 入内存与磁盘的都是快照 ——
 *   拿到返回值后再改它不会让内存与磁盘分叉。
 */
export interface StorageFile {
    /** 数据名（相对数据目录，多级用 `/` 分隔，不含 `.json`） */
    readonly name: string;
    /** 文件绝对路径 */
    readonly file: string;
    /** 磁盘上是否有这个文件（有未落盘改动而文件不存在时仍为 `false`） */
    exists(): boolean;
    /** 有未落盘的改动（写盘失败，或文件损坏期间的写入） */
    readonly dirty: boolean;
    /** 磁盘内容是否已损坏（损坏期间写入只进内存、不落盘） */
    readonly corrupted: boolean;

    /**
     * 读取整份内容；文件不存在（或内容是 `null`）时返回 `fallback`
     *
     * 返回的是副本。
     *
     * ```js
     * const accounts = storage.file('accounts').read({});
     * ```
     */
    read<T = Record<string, any>>(fallback?: T): T;

    /**
     * 覆盖整份内容；不可 JSON 化的值直接抛 `TypeError`
     *
     * 整份写成 `null` / `undefined` 等于「没有这份数据」，同样抛错：
     * 清空用 `remove()`，删字段从对象里删。嵌套值为 `null` 不受影响。
     */
    write<T>(value: T): T;

    /**
     * 读改写
     *
     * `updater` 必须是同步函数（异步读改写不原子）；返回 `undefined` 视为删除文件。
     * 返回的是 `updater` 的返回值本身；存储内部存快照，拿到后再改它不影响已落盘的数据。
     */
    update<T = Record<string, any>>(updater: (value: T) => T, fallback?: T): T;

    /**
     * 删除文件（不存在时无操作）
     *
     * 删除失败时缓存保持不变，下次 `read()` 仍是磁盘上的旧内容。
     */
    remove(): void;
    /** 丢弃内存缓存，下次读取重新解析（未落盘的改动会丢失并告警） */
    invalidate(): void;
}

/**
 * 插件数据目录
 *
 * 管理 `data/<插件ID>/` 下的 JSON 文件与子目录，由框架在 `setup` 阶段创建。
 * 插件 ID 为空时目录为 `null`，此时 `file()` / `dirOf()` 抛错。
 *
 * 名字是**相对数据目录的路径**，可多级（`/` 分隔），中间目录自动创建。
 * 名字统一转小写，`file('State')` 与 `file('state')` 是同一份文件。
 *
 * ```js
 * this.ctx.storage.file('accounts').read()          // data/<id>/accounts.json
 * this.ctx.storage.file('messages/10001').write({}) // data/<id>/messages/10001.json
 * this.ctx.storage.dirOf('logs/2026')               // data/<id>/logs/2026/（已创建）
 * this.ctx.dataDir                                  // data/<id>/ 绝对路径
 * ```
 */
export interface Storage {
    /** 数据目录绝对路径；不可用时为 `null` */
    readonly path: string | null;
    /** 数据目录是否可用 */
    readonly available: boolean;

    /**
     * 取一个 JSON 文件句柄（句柄本身不建文件，首次写入时才落盘）
     *
     * `name` 可多级、可省 `.json`，统一转小写：`file('Messages/10001')` → `data/<id>/messages/10001.json`。
     * 越界（`../x`、绝对路径）、空路径段、NUL 字符、`:` 与 Windows 保留设备名抛 `PluginError`。
     */
    file(name: string): StorageFile;

    /**
     * 取子目录（不存在则创建，创建失败抛错），返回绝对路径
     *
     * 用于日志、二进制、引擎安装等非 JSON 数据；同样支持多级（`dirOf('a/b/c')`）。
     * 每次调用都会 `mkdir`（幂等）：目录可能被外部删掉，不会缓存「已创建」。
     */
    dirOf(name: string): string;

    /**
     * 递归列出已有的 JSON 数据名，与 `file()` 入参同形
     *
     * `['accounts', 'messages/10001', 'stats']`；`.json.tmp` 不算。
     * 名字统一转小写，可直接传给 `file()`。
     */
    names(): string[];
}
// ── 图片渲染（shotium） ─────────────────────────────────────

export interface RenderOptions {
    /** 视口宽度（CSS 像素），默认 800 */
    width?: number;
    /** 像素密度，默认 2（二倍图） */
    deviceScaleFactor?: number;
    /** 输出格式，默认 png */
    type?: 'png' | 'jpeg';
    /** jpeg 质量 1-100，默认 90 */
    quality?: number;
    /** 页面加载超时（毫秒），默认 20000 */
    timeout?: number;
    /** 相对资源根目录；`file` 忽略此项（按文件所在目录解析） */
    baseUrl?: string | null;
}

/**
 * 渲染器（shotium）
 *
 * 内置精简版 Chromium 内核（Blink + Skia，无 V8），随 `@pixel.js/shotium` 分发，
 * 不需要系统安装浏览器；模板里的 `<script>` 不会执行。
 *
 * 引擎由框架主进程唯一持有（每进程只能有一个 Blink），插件这一侧只负责
 * 把 HTML 落到临时文件、编译模板，再请求截图。
 */
export interface Renderer {
    /** HTML 字符串 → 图片 Buffer */
    html(source: string, options?: RenderOptions): Promise<Buffer>;
    /** 本地 HTML 文件 → 图片 Buffer（相对资源按文件目录解析） */
    file(file: string, options?: RenderOptions): Promise<Buffer>;
    /** 插件 `resources/` 下的模板 → 图片 Buffer（art-template 语法子集） */
    template(name: string, data?: Record<string, any>, options?: RenderOptions): Promise<Buffer>;
    /** 只渲染模板，返回 HTML 文本 */
    markup(name: string, data?: Record<string, any>): Promise<string>;
}

// ── 多文件配置（`config/<id>/*.yaml`） ──────────────────────

/**
 * 单文件句柄。`field` 支持点号路径（`'a.b.c'`）。
 *
 * 声明了包内默认配置（`super({ configs })`）的文件是**分层**的：
 * `all()` / `get()` 返回「默认值 ← 用户配置」的合并结果，插件升级新增的字段
 * 不用用户手动补。写回时**只增不删**：补入默认值里缺少的字段，用户已写的值不变。
 */
export interface PluginConfigFile {
    readonly name: string;
    exists(): boolean;
    /** 合并后的完整配置（含默认值） */
    all(): Record<string, any>;
    /** 只读用户文件本身，不含默认值 */
    raw(): Record<string, any>;
    /** 包内默认值；未声明时为 `{}` */
    defaults(): Record<string, any>;
    get<T = unknown>(field: string, fallback?: T): T;
    has(field: string): boolean;
    set(field: string, value: unknown): Record<string, any>;
    setMany(patch: Record<string, any>): Record<string, any>;
    /** 删除用户文件里的值，该字段回落到默认值 */
    delete(field: string): Record<string, any>;
    /** 整份替换用户文件（落盘内容不含默认值，返回值为含默认值的完整配置）；`replace({})` 即重置为默认 */
    replace(data: Record<string, any>): Record<string, any>;
    invalidate(): void;
}

/**
 * 配置目录：一个插件独占 `config/<id>/`，目录下每个 yaml 是一份独立配置。
 *
 * 文件名只允许字母、数字、`_`、`-`、`.`。
 * 经 `super({ configs })` 声明过的目标文件会与包内默认配置分层合并。
 */
export interface PluginConfig {
    readonly dir: string;
    file(name: string): PluginConfigFile;
    all(name: string): Record<string, any>;
    /** 只读用户文件本身，不含默认值 */
    raw(name: string): Record<string, any>;
    /** 包内默认值；未声明时为 `{}` */
    defaults(name: string): Record<string, any>;
    get<T = unknown>(name: string, field?: string, fallback?: T): T;
    set(name: string, field: string, value: unknown): Record<string, any>;
    setMany(name: string, patch: Record<string, any>): Record<string, any>;
    delete(name: string, field: string): Record<string, any>;
    replace(name: string, data: Record<string, any>): Record<string, any>;
    names(): string[];
}

// ── 日志 ─────────────────────────────────────────────────────

/**
 * 日志器
 *
 * 模块级单例，插件在**任意文件**里都能直接用，不需要框架把实例传进来：
 *
 * ```js
 * import { logger } from 'xiaobot/sdk';
 *
 * logger.info('[Mcp] 已连接', { tools: 12 });
 * ```
 *
 * 签名与 `console` 一致：多参数空格连接，`Error` 取堆栈、对象走 JSON。
 * 框架只补时间与级别，不加归属列 —— 归属是内容的一部分，自己写进去。
 */
export interface Logger {
    trace(...args: unknown[]): void;
    debug(...args: unknown[]): void;
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
    fatal(...args: unknown[]): void;
    /** `info` 的别名 */
    log(...args: unknown[]): void;
}

/** 模块级日志器；写入端由运行时装配，插件不需要关心 */
export const logger: Logger;

/**
 * 取当前线程的插件上下文（与 `this.ctx` 是同一个对象）
 *
 * 给拿不到 `this` 的地方用：`apps/` 模块里导出的普通函数、`src/` 下被 import 的工具函数。
 *
 * ```js
 * import { pluginContext } from 'xiaobot/sdk';
 * const prefs = pluginContext().storage.file('prefs');
 * ```
 *
 * 框架在 `import` 插件入口之前就配好身份、路径、`storage`、`timers`、`meta` 与
 * 账号快照，所以**模块顶层即可用**；`ctx.configs` 例外，它要等插件类的声明，
 * `onLoad` 起可用。上下文尚未挂上时抛错，不返回 `null`。
 */
export function pluginContext(): PluginContext;

// ── 通用工具 ────────────────────────────────────────────────

/** 生成唯一 ID（ULID） */
export function newId(): string;

/**
 * 超时包装
 *
 * `ms` 为 0 或不合法时不限制，原样返回。超时以 `ActionError` 拒绝。
 */
export function withTimeout<T>(input: Promise<T> | T, ms: number, message?: string, retcode?: number): Promise<T>;

/** 当前秒级时间戳 */
export function nowSeconds(): number;

/** 从任意值取出错误信息（Error 取 message，其余 `String()`） */
export function messageOf(error: unknown): string;

/** 截断到一行：换行替换为 `⏎`，超出 `max` 以 `…` 结尾；`max <= 0` 返回空串 */
export function truncate(value: unknown, max?: number): string;

/**
 * 并发限流器：限制「同时进行」的任务数，超出的排队等待
 *
 * `acquire()` 取名额，用完必须 `release()` 归还。
 */
export class Semaphore {
    /** @param limit 小于 1 或非数字时不限制 */
    constructor(limit: number);
    /** 是否启用限制 */
    readonly enabled: boolean;
    /** 当前在跑的任务数 */
    readonly active: number;
    /** 取一个名额，没有空位就排队 */
    acquire(): Promise<void>;
    /** 归还名额，或直接转交给队首 */
    release(): void;
}

// ── 动作响应 ────────────────────────────────────────────────

/** 成功响应 */
export function ok<T = unknown>(data?: T, echo?: string): ActionResponse<T>;

/** 失败响应 */
export function fail<T = unknown>(retcode: number, message?: string, echo?: string, data?: T): ActionResponse<T>;

// ── 返回码与状态 ────────────────────────────────────────────

/** OneBot v12 返回码常量 */
export const RetCode: Readonly<Record<string, number>>;

/** 账号状态枚举（`registered` / `online` / `degraded` / `offline`） */
export const AccountStatus: Readonly<{
    REGISTERED: string;
    ONLINE: string;
    DEGRADED: string;
    OFFLINE: string;
    [key: string]: string;
}>;

// ── 消息段工具 ──────────────────────────────────────────────

/** 直接构造消息段，等价于 `seg[type](...)` 的显式形式 */
export function createSegment(type: string, data?: Record<string, unknown>): MessageSegment;

/** 取全部 text 段拼接后的文本 */
export function extractText(message: MessageSegment[] | MessageSegment | string | null | undefined): string;

/** 消息的替代文本 */
export function toAltMessage(message: MessageSegment[] | MessageSegment | null | undefined): string;

// ── 子进程 ─────────────────────────────────────────────────

/**
 * `this.spawn()` 的启动选项
 *
 * 与 `node:child_process.spawn` 的 options 一致，常用的四个列出：
 */
export interface SpawnOptions {
    /** 工作目录 */
    cwd?: string;
    /** 环境变量，默认继承父进程 */
    env?: Record<string, string | undefined>;
    /** 标准输入：默认管道 */
    stdio?: 'pipe' | 'ignore' | 'inherit' | Array<any>;
    /** Windows 下不弹控制台窗口 */
    windowsHide?: boolean;
    [key: string]: any;
}

/**
 * 被托管的子进程
 *
 * 与 `node:child_process.spawn` 的返回值一致（`stdout` / `stderr` / `kill()` / 事件都在），
 * 额外提供 `done`：收集 stdout/stderr 并在退出时 resolve 退出码。
 * 启动失败（命令不存在）时 `done` 以 `code: -1` resolve，不抛出。
 *
 * 输出有上限（每个流 512 KB）：超出后保留头尾，`truncated` 为 `true`。
 */
export interface ManagedChildProcess {
    readonly pid: number | undefined;
    readonly stdout: any;
    readonly stderr: any;
    /** 结束进程；已结束时返回 false */
    kill(signal?: string): boolean;
    /** `true` 表示进程已结束 */
    readonly killed: boolean;
    /** 进程退出时的结果；命令不存在时 `code` 为 -1 */
    readonly done: Promise<{
        code: number;
        signal: string | null;
        stdout: string;
        stderr: string;
        /** 输出超过上限、被截断时为 true（只保留了头尾） */
        truncated: boolean;
    }>;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
}

// ── 定时器 ─────────────────────────────────────────────────

/** 取消句柄 */
export interface Disposable {
    (): void;
}

/** 定时器句柄 */
export interface TimerHandle {
    /** 任务标识 */
    readonly key: string;
    /** 取消该任务 */
    cancel(): boolean;
}

/** 登记定时任务的可选项 */
export interface TimerOptions {
    /** 日志与列表展示用的人类可读名 */
    label?: string;
    /** 回调入参，随任务落盘，触发时作为第一个参数交给回调 */
    data?: unknown;
    /**
     * 补跑：重启或恢复时若发现「本该触发的那一次没跑过」，立即补跑**一次**。
     *
     * 只补最近错过的一次，不补齐中间所有次数；多次重启也只会补一次。
     * 默认 `false`，关闭时不记录触发时间，零额外开销。
     */
    catchUp?: boolean;
}

/**
 * 定时器
 *
 * 在插件自己的线程里创建，回调也在本线程执行，`this` 绑定到插件实例。
 * 插件停用时框架自动 `dispose()`，不需要自己保存取消句柄。
 *
 * **任务由 key 标识，同一个 key 再次登记即更新**，所以 `onStart` 里声明式
 * 创建天然幂等。回调用方法名（函数无法序列化，传函数只活在内存里）。
 *
 * **回调只在插件入口类（第一个导出的类）上找**：多个类同名时不会静默选中
 * 某一个；要调用其它类的方法，在入口类上包一层转发方法。
 *
 * ```js
 * onStart() {
 *     this.timers.interval('heartbeat', 60_000, 'heartbeat', { label: '心跳' });
 *     this.timers.at('remind-a', nextRunAt, 'remind', { data: { text: '开会' } });
 * }
 *
 * remind(data) { console.log(data.text); }
 * ```
 */
export interface Timers {
    /** 活跃句柄数（暂停中为 0） */
    readonly size: number;
    /** 已登记的定义数（含暂停中与实现缺失的） */
    readonly defined: number;

    /**
     * 固定间隔
     * @param key 任务标识
     * @param ms 间隔毫秒
     * @param handler 方法名、函数，或直接给 options（此时回调用 key 作方法名）
     */
    interval(
        key: string,
        ms: number,
        handler?: string | ((data?: unknown) => unknown) | TimerOptions,
        options?: TimerOptions
    ): TimerHandle;

    /**
     * 一次性延时
     *
     * 落盘存绝对触发时刻：进程重启后按剩余时间重建，已过期则丢弃。
     */
    timeout(
        key: string,
        ms: number,
        handler?: string | ((data?: unknown) => unknown) | TimerOptions,
        options?: TimerOptions
    ): TimerHandle;

    /** 指定时刻（一次性） */
    at(
        key: string,
        when: Date | number,
        handler?: string | ((data?: unknown) => unknown) | TimerOptions,
        options?: TimerOptions
    ): TimerHandle;

    /** cron 表达式：六段（含秒）或五段 */
    cron(
        key: string,
        expression: string,
        handler?: string | ((data?: unknown) => unknown) | TimerOptions,
        options?: TimerOptions
    ): TimerHandle;

    /** 取一条任务概要；`includeData` 为真时带业务数据 */
    get(key: string, includeData?: boolean): TimerInfo | null;
    /** 列出全部任务概要；`includeData` 为真时带业务数据 */
    list(includeData?: boolean): TimerInfo[];
    /** 是否已登记该 key */
    has(key: string): boolean;
    /** 取消一条任务 */
    cancel(key: string): boolean;
    /** 按磁盘重建任务表（备份导入用；不删记录文件），暂停中不改变暂停状态 */
    reload(): TimerReloadResult;
    /** 清空全部任务并删除记录文件（整体重置用） */
    clear(): Timers;
    /** 取消全部任务 */
    dispose(): void;
}

/** `reload()` 的结果 */
export interface TimerReloadResult {
    /** 读回且实现完整的任务数（实现缺失的记录不计；暂停中不剔除过期任务，不等于可触发数） */
    restored: number;
    /** 因过期或表达式失效被丢弃的任务数 */
    dropped: number;
}

/** 任务概要 */
export interface TimerInfo {
    key: string;
    handler: string | null;
    label: string;
    kind: 'interval' | 'timeout' | 'at' | 'cron';
    /** 找不到实现方法：记录留在磁盘但不会触发 */
    orphan: boolean;
    /** 下次触发时刻；`interval` 无固定锚点，为 null */
    nextRun: number | null;
    /** 业务数据；仅在第二参为 `true` 时返回 */
    data?: unknown;
}

// ── 上下文 ───────────────────────────────────────────────────

/**
 * 插件上下文 `this.ctx`
 *
 * 由宿主在 `load` 阶段注入，**早于 `import` 插件入口**：身份、路径、存储、定时器、
 * 账号快照、插件元信息在模块顶层就已可用；`configs` 需要插件类的声明，晚一步
 * （实例建好后、`onLoad` 前）就绪。规则、定时器、事件分发都在 worker 线程本地执行，
 * 只有需要内核能力的部分（动作调用、出图）才走 RPC。
 */
export interface PluginContext {
    readonly pluginId: string;
    readonly logger: Logger;
    readonly log: Logger;
    readonly meta: PluginMeta;
    readonly seg: SegmentBuilder;

    /**
     * 事件闸门：`false` 时事件不投递、定时器不触发
     *
     * `onStart` 跑完才放开；蓝绿重载的静音启动、`onPause`、`onStop` 期间为 `false`。
     */
    readonly enabled: boolean;

    /** 插件配置目录 `config/<id>/`，首次启动自动创建 */
    readonly configDir: string | null;
    /** 插件数据目录 `data/<id>/`，框架已创建；与 `storage.path` 相同 */
    readonly dataDir: string | null;
    /** 插件包根目录（含 `package.json` / `config/` / `resources/`） */
    readonly pluginDir: string | null;
    /** 插件临时目录 `temp/<id>/`，可随时清空 */
    readonly tempDir: string | null;
    /** 多文件配置读写（`onLoad` 起可用） */
    readonly configs: PluginConfig | null;
    /** 全局路径常量（只读），与 SDK 的 `paths` 导出是同一个对象 */
    readonly paths: Paths;

    /** 插件数据目录：管理 `data/<id>/` 下的 JSON 文件与子目录 */
    readonly storage: Storage;
    /** 定时器（interval / timeout / cron），随插件停用自动取消 */
    readonly timers: Timers;

    /** 图片渲染（shotium）：html / file / template / markup */
    readonly render: Renderer;

    /** 托管资源：卸载时自动释放 */
    effect(factory: () => void | (() => void)): Disposable;

    /**
     * 启动外部进程；插件停用/卸载时框架自动结束
     *
     * 与 `node:child_process.spawn` 一致，额外带 `done` Promise。
     */
    spawn(command: string, args?: string[], options?: SpawnOptions): ManagedChildProcess;

    /** 登记跨插件服务（实现留在本线程，只把方法名报给内核） */
    provide(name: string, impl: Record<string, (...args: any[]) => unknown>): void;
    /** 取得远端服务代理，所有方法返回 Promise */
    service(name: string): Record<string, (...args: any[]) => Promise<unknown>>;
    hasService(name: string): boolean;

    bot(accountId?: string): Bot;
    accounts(): AccountSnapshot[];
    /**
     * 取会话（非事件路径用：定时提醒、主动发言）
     *
     * **必须给出账号**：不传 `accountId` 就视为不可用（`available === false`），
     * 不会按平台挑一个。账号离线或平台不符同样不可用，调用方自行跳过。
     */
    session(key: string, options?: { accountId?: string }): Session;
}

/** 插件清单（`package.json` 里的标识信息） */
export interface PluginMeta {
    id: string;
    name: string;
    version: string;
    description: string;
    [key: string]: unknown;
}

// ── 插件声明 ─────────────────────────────────────────────────

export interface RuleSpec {
    reg: string | RegExp;
    /**
     * 处理器
     *
     * 返回值决定要不要继续交给后面的规则：`true` 允许继续（优先级更低的插件
     * 也能收到这条消息），其余任何返回值（含不返回）都停止传递；超时按停止处理。
     */
    fnc: string | ((e: Event) => unknown);
    /**
     * 事件过滤器，只能写字符串或字符串数组
     *
     * 规则要在内核侧完成匹配，必须可跨线程传输；函数与对象会在装载时报错。
     * 需要更细的条件时用 `reg` 或写在处理器里。
     */
    event?: string | string[];
    priority?: number;
}

/**
 * 插件基类
 *
 * ```ts
 * export default class Demo extends Plugin {
 *     constructor() { super({ title: '示例', rule: [{ reg: '^#帮助$', fnc: 'help' }] }); }
 *     async help(e: Event) { await e.reply('…'); }
 * }
 * ```
 *
 * 生命周期钩子都可以不写；模块的同名钩子由框架驱动，覆盖时不需要 `super.onLoad()`。
 * 只有暂停/恢复走 `onPause` / `onResume`；停用、蓝绿重载与进程重启都不会触发它们。
 */
export class Plugin {
    constructor(spec?: PluginSpec);

    /** 展开后的声明：规则、模块、子标题都在这里 */
    readonly spec: {
        title: string;
        dsc: string;
        titles: string[];
        apps: PluginApp[];
        rule: RuleSpec[];
        provides: string[];
        inject: string[];
        injectOptional: string[];
    };

    /** 框架注入的上下文（`onLoad` 之前为 null） */
    readonly ctx: PluginContext | null;

    /** 当前正在处理的会话（规则处理器执行期间可用） */
    readonly e: Event | null;

    readonly title: string;
    readonly dsc: string;
    /** 插件配置目录 `config/<id>/` */
    readonly configDir: string | null;
    /** 插件数据目录 `data/<id>/`，框架已创建 */
    readonly dataDir: string | null;
    /** 插件包根目录（含 `package.json` / `resources/`） */
    readonly pluginDir: string | null;
    /** 插件临时目录 `temp/<id>/`，可随时清空 */
    readonly tempDir: string | null;
    /** 多文件配置读写（`onLoad` 起可用） */
    readonly configs: PluginConfig | null;
    /** 全局路径常量（与 SDK 的 `paths` 是同一个对象） */
    readonly paths: Paths | null;
    readonly logger: Logger;
    readonly log: Logger;
    /** 图片渲染（需上下文已绑定；构造期为 `null`） */
    readonly render: Renderer | null;
    /** 消息段构造器，等价于 SDK 的 `seg` */
    readonly seg: SegmentBuilder | null;
    /** 定时器：回调在本线程执行，`this` 为插件实例 */
    readonly timers: Timers | null;

    /** 机器人动作门面；多账号时传 `accountId`，不传取第一个在线账号 */
    bot(accountId?: string): Bot | null;
    /** 账号快照（同步、只读）：查机器人 QQ 与主人列表 */
    accounts(): AccountSnapshot[];

    /** 托管资源：插件停用/卸载时自动执行返回的清理函数 */
    effect(factory: () => void | (() => void)): Disposable;

    /**
     * 启动外部进程；插件停用/卸载时框架自动结束
     *
     * 省去自己维护 children 集合与 `onStop` 里逐个 kill。
     * 与 `node:child_process.spawn` 一致，额外带 `done` Promise。
     */
    spawn(command: string, args?: string[], options?: SpawnOptions): ManagedChildProcess;

    onLoad(): Promise<void>;
    onStart(): Promise<void>;
    /** 暂停：事件与 SDK 定时器已停，清理自有资源 */
    onPause(): Promise<void>;
    /** 恢复：重建 `onPause` 里释放的资源 */
    onResume(): Promise<void>;
    onStop(): Promise<void>;
}

/** `super()` 的参数 */
export interface PluginSpec {
    /**
     * 子类标识
     *
     * 插件名（ID）由 `package.json` 的 `name` 决定，代码里不声明。
     * 一个插件包通常只导出一个 `Plugin` 子类，功能拆成若干 `apps`；
     * 也可以导出多个子类，各自用自己的 `title` 标识。
     */
    title?: string;
    dsc?: string;
    /** 默认事件类型，默认 `'message'` */
    event?: string | string[];
    /** 数值越小越先执行，默认 5000 */
    priority?: number;
    /**
     * 功能模块
     *
     * 纯对象，不实例化、没有独立生命周期：把规则 / 处理器按功能分组塞进来即可。
     * 规则的处理函数写在模块里（与方法同名），或者在插件类上。
     *
     * 想「一个文件一个模块」时用 `loadModules` 一次收齐：
     * `apps: await loadModules('./apps', { base: import.meta.url })`。
     */
    apps?: PluginApp[];
    rule?: RuleSpec[];
    provides?: string[];
    inject?: string[];
    injectOptional?: string[];
    /**
     * 默认配置文件声明
     *
     * `source` 相对插件包根目录，`target` 相对 `config/<插件 ID>/`。
     * 首次启动自动拷贝；目标已存在则跳过（不覆盖用户改动）。
     */
    configs?: ConfigDeclaration[];
}

/**
 * 功能模块
 *
 * 就是 `export default { … }` 出来的普通对象：放在插件包 `apps/` 目录下，
 * 或在 `super({ apps: [...] })` 里直接声明。
 * 规则里的 `fnc` 与方法同名：类方法或模块方法都可以（两边重名会报错）。
 */
export interface PluginApp {
    /** 插件列表里显示的子标题 */
    title?: string;
    /** 模块描述；插件类没写 `dsc` 时用它 */
    dsc?: string;
    /** 本模块规则的默认事件类型（优先级低于规则自身的 `event`） */
    event?: string | string[];
    /** 本模块规则的默认优先级（优先级低于规则自身的 `priority`） */
    priority?: number;
    /** 规则声明；处理器用模块里同名的方法 */
    rules?: RuleSpec[];
    provides?: string[];
    inject?: string[];
    injectOptional?: string[];
    configs?: ConfigDeclaration[];
    /** 由插件类的生命周期按顺序驱动 */
    onLoad?(plugin: Plugin): unknown;
    onStart?(plugin: Plugin): unknown;
    onPause?(plugin: Plugin): unknown;
    onResume?(plugin: Plugin): unknown;
    onStop?(plugin: Plugin): unknown;
}

/** 默认配置声明：`plugins/<id>/config/default.yaml` → `config/<id>/api.yaml` */
export interface ConfigDeclaration {
    /** 插件包内的相对路径，如 `'config/default.yaml'` */
    source: string;
    /** 目标文件名，如 `'api.yaml'`；不可为绝对路径或包含 `..` */
    target: string;
}

// ── 目录批量导入 ─────────────────────────────────────────────

/**
 * 批量导入目录下的 ESM 模块，返回各模块的 `default` 导出
 *
 * 「一个文件一个对象」的目录用它一行收齐，新增文件不必回入口改清单。
 * 顺序是路径字典序（仅为确定性）；真正决定执行先后的是模块自己声明的
 * `priority`，`priority` 相同时也只影响同一插件内的相对次序。
 *
 * 缺 `default` 或目录下一个模块都没有时直接抛错，不静默跳过。
 * 目录里确实有不该导入的文件时用 `filter` 排除。
 *
 * ```js
 * const apps = await loadModules<PluginApp>('./apps', { base: import.meta.url });
 * ```
 */
export function loadModules<T = PluginApp>(
    dir: string | URL,
    options?: {
        /** 解析相对 `dir` 的基准，通常是 `import.meta.url`；给相对路径时必填 */
        base?: string | URL;
        /** 是否递归子目录，默认 `true` */
        recursive?: boolean;
        /** 返回 `false` 的文件跳过；参数是模块绝对路径 */
        filter?: (file: string) => boolean;
    }
): Promise<T[]>;

// ── 错误 ─────────────────────────────────────────────────────

/** 框架错误基类：携带机器可读的 `code` 与 OneBot v12 的 `retcode` */
export class XiaobotError extends Error {
    readonly code: string;
    readonly retcode: number | null;
}

/** 动作调用失败 */
export class ActionError extends XiaobotError {
    constructor(message: string, retcode?: number, options?: { code?: string; cause?: unknown });
}

/** 插件加载、生命周期或运行时错误 */
export class PluginError extends XiaobotError {
    constructor(message: string, options?: { code?: string; cause?: unknown });
}

/** 图片渲染失败（不涉及协议返回码，因此不继承 `XiaobotError`） */
export class ShotiumError extends Error {}
