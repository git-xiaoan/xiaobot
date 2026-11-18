import { Adapter } from '../../core/adapter/adapter.js';
import { Transport } from '../../core/adapter/transport.js';
import { fail } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { MockWorld } from './state.js';
import { dispatch } from './actions.js';
import { MockConsole } from './console/console.js';
import { buildMessageEvent } from './events.js';
import { MOCK_ACTIONS, MOCK_SEGMENTS } from './constants.js';
import { logger } from '../../shared/logger/logger.js';
import { DATA_DIR } from '../../shared/paths.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Mock 适配器
 *
 * 把终端当成一个真实用户，用于在没有任何平台凭据的情况下开发插件：
 * - 控制台输入即为「用户消息」，插件回复直接打印回来
 * - 可切换私聊 / 群聊 / 频道，可模拟通知、请求、元事件
 * - 好友、群、群成员、群公告是独立维护的模拟数据（`state.js`）
 * - 写操作只返回成功、不改变状态，需要改状态时用控制台指令
 *
 * 配置项：
 * - `console`：是否启动交互式控制台，默认 `true`（仅 TTY 生效）
 * - `demo`：启动后是否抛一条示例消息，默认 `false`
 * - `self_id`：机器人 ID，默认取账号配置
 * - `sender_id`：默认「用户」ID，默认 `20001`
 * - `detail_type` / `group_id`：控制台初始会话，默认私聊
 * - `persist`：模拟世界是否有盘保存，默认 `true`
 *   存到 `data/mock/<实例名>.json`，只存「控制台指令维护的场景」
 *   （好友 / 群 / 成员 / 公告 / 禁言）与会话状态（当前会话、发送者）。
 *   消息、点赞、请求等运行时产物不存；插件经动作改的数据也不触发写盘。
 *   落盘时机是**每条控制台指令执行完**，没有定时器。
 */
export class MockAdapter extends Adapter {
    static type = 'mock';
    static label = 'Mock';

    /** @type {MockWorld} */
    world = new MockWorld();
    /** @type {MockConsole | null} */
    console = null;

    #self = { platform: 'mock', user_id: '10000' };
    #sender = '20001';
    #context = { detailType: 'private', groupId: undefined, userId: '20001', guildId: undefined, channelId: undefined };
    /** @type {string | null} */
    #lastMessageId = null;
    /** @type {string[]} 输出缓冲，测试可断言 */
    #outputs = [];
    /** @type {Array<{ params: Record<string, any>, at: number }>} 发出的 send_message 记录 */
    #sentMessages = [];
    #timer = null;
    /** 持久化文件；为空表示不写盘 */
    #persistFile = null;
    /** 上一次写盘时的快照，用于脏检查 */
    #persisted = null;

    constructor(options) {
        super(options);
        this.setCapabilities({
            actions: MOCK_ACTIONS,
            segments: MOCK_SEGMENTS,
            detailTypes: ['private', 'group', 'channel'],
            multiplex: true,
            transports: [Transport.NATIVE],
            features: { 'message.delete': true },
        });
        this.accounts = options.context?.accounts ?? (() => []);
    }

    // ── 公开状态（供测试） ────────────────────────────────

    /** 机器人身份 */
    get self() {
        return { ...this.#self };
    }

    /** 当前「用户」发送者 */
    get sender() {
        return this.#sender;
    }

    /** 当前会话 */
    get contextInfo() {
        return { ...this.#context };
    }

    /** 输出缓冲（控制台回显） */
    get outputs() {
        return [...this.#outputs];
    }

    /** 已发出的 send_message 记录，供测试断言目标与内容 */
    get sent() {
        return [...this.#sentMessages];
    }

    // ── 生命周期 ──────────────────────────────────────────

    async start() {
        this.#resolveSelf();
        this.#resolveContext();
        this.#loadWorld();

        if (this.config.demo === true) {
            // 延迟一拍，等账号注册与插件就绪
            this.#timer = setTimeout(() => {
                this.simulateMessage({ text: '/echo hello from mock' });
            }, 100);
            this.#timer.unref?.();
        }

        logger.debug(`mock 会话：${this.#context.detailType}，发送者：${this.#sender}`);
    }

    /**
     * 连接确认后开控制台
     *
     * 放在这里而不是 `start()`：内核会先打 `适配器 <实例名> 已连接`，
     * 再打控制台提示，日志顺序才符合「先连上、再能用」。
     */
    async onConnected() {
        if (this.config.console === false || !process.stdin.isTTY) return;
        if (this.console) return;

        this.console = new MockConsole({
            host: this.#createConsoleHost(),
            output: (line) => this.#output(line),
        });
        this.console.start();
    }

    async stop() {
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = null;
        this.#saveWorld();
        this.console?.stop();
        this.console = null;
        this.#outputs = [];
        this.world.reset();
    }

    /** 当前适配器下的账号状态 */
    async listAccounts() {
        const accounts = this.accounts();
        if (accounts.length) {
            return accounts.map((account) => ({ self: { ...account.self }, online: true }));
        }
        return [{ self: { ...this.#self }, online: true }];
    }

    // ── 动作 ──────────────────────────────────────────────

    /**
     * 执行动作
     * @param {{ action: string, params?: Record<string, any>, self?: any }} request
     */
    async callAction({ action, params = {}, self = null, origin = null }) {
        if (!this.capabilities.supportsAction(action)) {
            return fail(RetCode.UNSUPPORTED_ACTION, `mock 未声明动作 ${action}`);
        }

        try {
            const response = await dispatch(this.#actionContext({ self, origin }), action, params);
            if (response?.status === 'ok' && action === 'send_message') {
                this.#sentMessages.push({ params, at: Date.now() });
                if (response.data?.message_id) this.#lastMessageId = String(response.data.message_id);
            }
            return response;
        } catch (error) {
            const retcode = Number.isInteger(error?.retcode) ? error.retcode : RetCode.INTERNAL_HANDLER_ERROR;
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`mock 动作 ${action} 失败: ${message}`);
            return fail(retcode, message);
        }
    }

    /**
     * 动作依赖
     *
    /**
     * `self` 由分发器按账号传入：同一适配器挂多个账号时，回显才能标对账号。
     * `origin` 是发起模块，用它做内容前缀。
     */
    #actionContext({ self = null, origin = null } = {}) {
        return {
            world: this.world,
            self: self ?? this.#self,
            output: (line) => this.#output(line, origin),
        };
    }

    // ── 事件注入（供测试与 demo） ─────────────────────────

    /**
     * 注入一条消息事件
     * @param {{ text?: string, detail_type?: string, user_id?: string, group_id?: string, self?: any }} [input]
     */
    simulateMessage(input = {}) {
        const platform = input.self?.platform ?? this.#self.platform;
        const self = input.self ?? this.#self;
        const detailType = input.detail_type ?? this.#context.detailType;
        const senderId = input.user_id ?? this.#sender;
        const groupId = input.group_id ?? this.#context.groupId;
        const text = input.text ?? '/echo hello from mock';

        const message = [{ type: 'text', data: { text } }];
        // 同一个发送者对象既进消息表也进事件，只构造一次，
        // 避免两处不一致（改了记录里的昵称却忘了改事件）
        const sender = { user_id: senderId, nickname: `用户${senderId}` };
        const messageId = this.world.recordMessage({
            detail_type: detailType,
            group_id: groupId,
            user_id: senderId,
            sender,
            message,
        });

        const event = buildMessageEvent(
            { platform, user_id: self.user_id },
            {
                detail_type: detailType,
                message_id: messageId,
                message,
                user_id: senderId,
                group_id: groupId,
                guild_id: this.#context.guildId,
                channel_id: this.#context.channelId,
                sender,
            }
        );

        void this.#emit(event);
        return event;
    }

    // ── 控制台 host ──────────────────────────────────────

    /**
     * 供测试使用：取得控制台 host
     *
     * 生产路径下由 `start()` 交给 `MockConsole`；测试则直接拿它调 `executeCommand`，
     * 无需依赖 TTY。
     */
    consoleHostForTest() {
        return this.#createConsoleHost();
    }

    /**
     * 控制台与适配器之间的接口
     *
     * 单独抽出来，既让 console.js 保持纯净（不依赖适配器内部字段），
     * 也方便测试时构造一个假的 host。
     */
    #createConsoleHost() {
        return {
            world: this.world,
            self: this.#self,
            getContext: () => ({ ...this.#context }),
            setContext: (patch) => {
                Object.assign(this.#context, patch);
            },
            getSender: () => this.#sender,
            setSender: (userId) => {
                this.#sender = String(userId);
            },
            lastMessageId: () => this.#lastMessageId,
            emit: (event) => void this.#emit(event),
            reset: () => {
                this.world.reset();
                this.#lastMessageId = null;
            },
            // 指令跑完落盘（由 executeCommand 统一调用）
            persist: () => this.#saveWorld(),
            quit: () => {
                this.#output('控制台已退出（进程继续运行，重启可再次进入）');
                this.console?.stop();
                this.console = null;
            },
            output: (line) => this.#output(line),
        };
    }

    // ── 内部 ──────────────────────────────────────────────
    /**
     * 模拟世界的持久化文件
     *
     * 按实例名分开，多实例互不影响。
     * @returns {string}
     */
    #persistPath() {
        return path.join(DATA_DIR, 'mock', `${this.id}.json`);
    }

    /**
     * 从磁盘读回场景与会话状态
     *
     * 配置 `persist: false` 时不读不写；文件不存在或坏掉时用默认数据。
     * 会话状态（当前会话 / 发送者）优先生效，缺省时沿用配置值。
     */
    #loadWorld() {
        if (this.config.persist === false) return;
        this.#persistFile = this.#persistPath();

        try {
            const raw = JSON.parse(readFileSync(this.#persistFile, 'utf8'));
            if (this.world.load(raw?.world)) logger.debug(`mock 场景已从 ${this.#persistFile} 恢复`);
            // 上次停在群聊里，这次也停同一个群
            if (raw?.context && typeof raw.context === 'object') {
                this.#context = { ...this.#context, ...raw.context };
            }
            if (typeof raw?.sender === 'string' && raw.sender) {
                this.#sender = raw.sender;
            }
            // 世界被 reset 过，配置预建的群可能已消失，补回来保证会话可用
            if (this.#context.detailType === 'group' && !this.world.getGroup(this.#context.groupId)) {
                this.world.addGroup(this.#context.groupId);
            }
        } catch {
            // 首次启动或文件损坏：用默认数据，不阻断启动
        }
        this.#persisted = this.#snapshotOf();
    }

    /** 需要落盘的内容：场景 + 会话状态 */
    #snapshotOf() {
        return JSON.stringify({
            world: this.world.toJSON(),
            context: this.#context,
            sender: this.#sender,
        });
    }

    /**
     * 落盘
     *
     * 只在控制台指令执行后调用，没有定时器；内容未变时跳过写盘。
     */
    #saveWorld() {
        if (!this.#persistFile) return;
        const next = this.#snapshotOf();
        if (next === this.#persisted) return;
        try {
            mkdirSync(path.dirname(this.#persistFile), { recursive: true });
            writeFileSync(this.#persistFile, next);
            this.#persisted = next;
        } catch (error) {
            logger.warn(`mock 场景落盘失败: ${error.message}`);
        }
    }

    async #emit(event) {
        if (event?.type === 'message' && event.message_id) {
            this.#lastMessageId = String(event.message_id);
        }
        try {
            await this.emit(event);
        } catch (error) {
            logger.warn(`mock 事件分发失败: ${error instanceof Error ? error.message : error}`);
        }
    }

    /** 统一输出：走日志器，提示符擦行/重绘由 LogManager 的终端装饰器完成 */
    #output(line, origin = null) {
        this.#outputs.push(line);
        logger.info(origin ? `[${origin}] ${line}` : line);
    }

    /** 解析机器人身份：优先账号配置，其次 config.self_id */
    #resolveSelf() {
        const account = this.accounts().find((item) => item?.self) ?? null;
        if (account?.self) {
            this.#self = { platform: account.self.platform, user_id: String(account.self.user_id) };
        } else if (this.config.self_id) {
            this.#self = { platform: this.config.platform ?? 'mock', user_id: String(this.config.self_id) };
        } else {
            this.#self = { platform: this.config.platform ?? 'mock', user_id: '10000' };
        }
    }

    /** 解析控制台初始会话 */
    #resolveContext() {
        this.#sender = String(this.config.sender_id ?? '20001');

        const detailType = this.config.detail_type ?? 'private';
        if (detailType === 'group') {
            const groupId = String(this.config.group_id ?? '10001');
            if (!this.world.getGroup(groupId)) this.world.addGroup(groupId);
            this.#context = {
                detailType: 'group',
                groupId,
                userId: this.#sender,
                guildId: undefined,
                channelId: undefined,
            };
            return;
        }
        if (detailType === 'channel') {
            this.#context = {
                detailType: 'channel',
                groupId: undefined,
                userId: this.#sender,
                guildId: String(this.config.guild_id ?? '20001'),
                channelId: String(this.config.channel_id ?? '20002'),
            };
            return;
        }
        this.#context = {
            detailType: 'private',
            groupId: undefined,
            userId: this.#sender,
            guildId: undefined,
            channelId: undefined,
        };
    }
}

/** 注册工厂 */
export function createMockAdapter(options) {
    return new MockAdapter(options);
}
