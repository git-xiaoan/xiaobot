import { readFileSync, statSync } from 'node:fs';
import { AdapterError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { AccountStatus } from '../account/status.js';
import { AdapterCapabilities } from './capabilities.js';
import { Transport } from './transport.js';
import { MediaCache } from '../../shared/media/cache.js';
import { decodeInline, downloadUrl, localPathOf } from '../../shared/media/download.js';
import { logger } from '../../shared/logger/logger.js';
import { CACHE_DIR } from '../../shared/paths.js';

/**
 * 适配器基类
 *
 * 职责：入站把外部数据翻译为 OneBot v12 事件，出站把 v12 动作翻译为外部调用。
 * 子类必须声明静态 `type`，与 `accounts.yaml` 里的 `type` 对应。
 *
 * 子类至少要覆盖：`start` / `stop` / `callAction` / `setCapabilities`。
 * 其余（`init` / `onConnected` / `reportConnected` / `reportDisconnected` / `reportReady` /
 * `listAccounts` / `transportKind` / `endpoint`）都有默认实现。
 */
export class Adapter {
    static type = 'unknown';

    /** 人类可读的类型名，用于日志；未声明时回落到 `type` */
    static label = '';

    /** @type {AdapterCapabilities} */
    #capabilities;
    /** @type {MediaCache | null} 首次上抛事件时才创建 */
    #mediaCache = null;
    /** `kernel.yaml` 的 `cache` 段归一值 */
    #mediaConfig = null;

    /**
     * @param {{ id: string, config?: Record<string, any>, context: any,
     *   cacheConfig?: { enabled?: boolean, maxMb?: number, maxFileMb?: number, timeout?: number } }} options
     */
    constructor({ id, config = {}, context, cacheConfig = null }) {
        if (!id) throw new TypeError('适配器实例需要 id');
        this.id = id;
        this.config = config;
        this.context = context;
        this.#mediaConfig = cacheConfig;
        this.#capabilities = new AdapterCapabilities();
    }

    /** 媒体缓存配置（供子类决定单文件上限等） */
    get mediaConfig() {
        return this.#mediaConfig ?? {};
    }

    /** 媒体缓存实例：懒创建，未启用时为 null */
    get mediaCache() {
        if (this.#mediaCache === null) {
            const options = this.mediaConfig;
            if (options.enabled === false) return null;
            this.#mediaCache = new MediaCache({
                dir: CACHE_DIR,
                maxMb: options.maxMb ?? 512,
                maxFileMb: options.maxFileMb ?? 64,
            });
        }
        return this.#mediaCache;
    }

    /**
     * 取媒体原始字节
     *
     * 适配器按需覆盖：默认只处理**不需要平台凭据**的来源
     * （内嵌 base64 / data URL、http(s) 直链、已经是本地路径）。
     * 平台编号类（Telegram `file_id`、OneBot 会话内文件名）必须由子类
     * 调平台接口换取，否则返回 null。
     *
     * @param {any} segment 消息段
     * @param {any} [event] 所属事件（子类可据此取 group_id / user_id）
     * @returns {Promise<Buffer | null>}
     */
    async downloadMedia(segment, event) {
        const data = segment?.data ?? {};
        const id = data.file_id;
        if (typeof id !== 'string' || !id) return null;

        const inline = decodeInline(id);
        if (inline) return inline;

        if (/^https?:\/\//i.test(id)) {
            const result = await downloadUrl(id, {
                timeoutMs: this.mediaConfig.timeout ?? 15_000,
                maxBytes: (this.mediaConfig.maxFileMb ?? 64) * 1024 * 1024,
            });
            if (result?.mime && !data.file_mime) data.file_mime = result.mime;
            return result?.buffer ?? null;
        }

        // 已经是本地路径（同机部署或共享挂载）：读字节后由缓存层拷入 temp/cache
        const local = localPathOf(id);
        if (local) {
            try {
                const maxBytes = (this.mediaConfig.maxFileMb ?? 64) * 1024 * 1024;
                const { size } = statSync(local);
                if (maxBytes && size > maxBytes) {
                    logger.debug(`${this.id} 本地媒体超过单文件上限 ${local}: ${size} 字节`);
                    return null;
                }
                return readFileSync(local);
            } catch (error) {
                logger.debug(`${this.id} 读取本地媒体失败 ${local}: ${error.message}`);
                return null;
            }
        }

        logger.debug(`${this.id} 无法解析媒体来源（${segment.type}）: ${String(id).slice(0, 48)}`);
        return null;
    }

    /**
     * 上抛事件：先把媒体落到本地，再交给内核
     *
     * 子类应一律通过它上抛，不要直接调 `context.emit`，
     * 否则插件拿到的仍是短命直链或平台编号。
     *
     * @param {any} event
     * @param {{ connectionId?: string }} [meta]
     */
    async emit(event, meta = {}) {
        const cache = this.mediaCache;
        if (cache) {
            try {
                await cache.attach(event, (segment) => this.downloadMedia(segment, event));
            } catch (error) {
                // 缓存失败不能挡住事件：插件至少还能拿到原始标识
                logger.warn(`${this.id} 媒体缓存失败: ${error.message}`);
            }
        }
        return this.context.emit(event, meta);
    }

    /** 适配器类型名 */
    get type() {
        return /** @type {typeof Adapter} */ (this.constructor).type;
    }

    /** 人类可读的类型名（日志用）；子类没声明 `static label` 时等于 `type` */
    get label() {
        return /** @type {typeof Adapter} */ (this.constructor).label || this.type;
    }

    /**
     * 本次实例使用的传输方式
     *
     * 取值必须是 `capabilities.transports` 之一；配置里没写时取第一项。
     */
    get transportKind() {
        return this.config?.transport ?? this.capabilities.transports[0] ?? Transport.NATIVE;
    }

    /**
     * 连接端点描述，写进「已就绪」日志
     *
     * 默认取 `url`；服务端类传输（ws-server / webhook）用 `host:port`。
     */
    get endpoint() {
        const config = this.config ?? {};
        if (typeof config.url === 'string' && config.url) return config.url;
        if (config.port !== undefined && config.port !== null) {
            const path = typeof config.path === 'string' ? config.path : '';
            return `${config.host ?? '0.0.0.0'}:${config.port}${path}`;
        }
        return '';
    }

    /** 能力声明 */
    get capabilities() {
        return this.#capabilities;
    }

    /** 允许子类在构造后设置能力 */
    setCapabilities(options) {
        this.#capabilities = new AdapterCapabilities(options);
        return this.#capabilities;
    }

    /** 初始化：仅做本地准备，不建立外部连接 */
    async init() {}

    /** 启动：建立连接、登录、注册账号 */
    async start() {}

    /**
     * 传输层当前是否已连通
     *
     * 无长连接的适配器（HTTP、服务端监听、mock）恒为 true；
     * 有长连接的适配器覆盖为 `this.#transport?.connected ?? false`。
     * 账号初始状态据此判定：未连通先标离线，重连成功后由 `reportConnected()` 纠正。
     */
    get connected() {
        return true;
    }

    /**
     * 批量上报账号状态
     *
     * 不传 `records` 表示「本实例当前绑定的全部账号」。
     * @param {string} status 见 `AccountStatus`
     * @param {string} [reason]
     * @param {Array<{ self: any }>} [records] 适配器自有的身份表
     */
    reportAll(status, reason = '', records = null) {
        const list = records ?? this.context?.accounts?.() ?? [];
        for (const item of list) {
            this.context?.reportStatus?.(item?.self ?? item, status, reason);
        }
    }

    /** 连接断了：把承载的账号标离线 */
    reportDisconnected(reason = '连接已断开') {
        this.reportAll(AccountStatus.OFFLINE, reason);
    }

    /**
     * 传输层每次连上时调用
     *
     * 只负责把账号标回在线：连上与重连的日志由传输层打印（它掌握重连次数），
     * 因此这里不输出日志，也就不会与传输层重复。
     */
    reportConnected() {
        this.reportAll(AccountStatus.ONLINE, 'adapter');
    }

    /**
     * 传输层能立刻确认监听成功、却不会再有「连上」事件的场合调用（服务端监听 / HTTP）
     *
     * 这类传输启动成功即视为就绪，没有重连概念，因此由适配器在 `start()` 末尾打一行。
     * 有 `onOpen` 的传输（正向 WS、各类网关）用 `连接成功` 那句，轮询由轮询循环自己报。
     */
    reportReady() {
        const endpoint = this.endpoint;
        const transport = this.transportKind;
        const detail = [endpoint, transport ? `[${transport}]` : ''].filter(Boolean).join(' ');
        logger.info(`适配器 ${this.id} 已就绪${detail ? ` ${detail}` : ''}`);
    }

    /**
     * 已经登录的身份列表
     *
     * 返回 `null`（基类默认）表示本适配器无法查询；返回数组时 `online: false` 表示已登出。
     * @returns {Promise<Array<{ self: { platform: string, user_id: string }, online?: boolean }> | null>}
     */
    async listAccounts() {
        return null;
    }

    /**
     * 连接已对外确认之后调用的钩子
     *
     * 内核确认适配器连通之后调用，适合做「连接成功后才成立」的事
     * （如开交互式控制台、发起首次同步）。
     */
    async onConnected() {}

    /** 停止：断开连接、释放资源 */
    async stop() {}

    /**
     * 执行动作
     * @param {{ action: string, params: Record<string, any>, self: { platform: string, user_id: string }, echo?: string }} _request
     */
    async callAction(_request) {
        throw new AdapterError(`适配器 ${this.type} 未实现 callAction`, { retcode: RetCode.UNSUPPORTED_ACTION });
    }
}
