import { Adapter } from '../../core/adapter/adapter.js';
import { Transport } from '../../core/adapter/transport.js';
import { AdapterError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { WsClient } from '../shared/ws-client.js';
import { HttpTransport } from '../shared/http-transport.js';
import { toId } from './mapping/common.js';
import { toV12Event } from './mapping/inbound.js';
import { adaptResponseData, toV11Action, toV12Response } from './mapping/outbound.js';
import { logger } from '../../shared/logger/logger.js';
import { messageOf } from '../../shared/util.js';

/**
 * v11 映射后支持的动作
 *
 * 不含 `get_status` / `get_version`：它们由内核内置实现接管（见 `action/builtin.js`）。
 */
export const V11_ACTIONS = [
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

/** 消息段类型 → v11 的下载动作 */
const DOWNLOAD_ACTION = Object.freeze({
    image: 'get_image',
    voice: 'get_record',
    audio: 'get_record',
    video: 'get_file',
    file: 'get_file',
});

/**
 * OneBot v11 适配器（NapCat / go-cqhttp 等）
 *
 * 与 onebot12 的区别只在翻译层：字段重命名、消息段映射、返回码归一化。
 * 传输层完全复用 `shared/ws-client` 与 onebot12 的 HTTP 传输。
 */
export class OneBot11Adapter extends Adapter {
    static type = 'onebot11';
    static label = 'OneBot v11';

    /** @type {any} */
    #transport = null;
    /** @type {Map<string, { self: any, online: boolean }>} */
    #accounts = new Map();
    #discovering = false;

    constructor(options) {
        super(options);
        this.setCapabilities({
            actions: [...V11_ACTIONS, ...(options.config?.actions ?? [])],
            segments: ['*'],
            detailTypes: ['private', 'group', 'channel'],
            multiplex: false,
            transports: [Transport.WS_CLIENT, Transport.HTTP],
            features: { 'message.delete': true },
        });
    }

    get platform() {
        return this.config.platform ?? 'qq';
    }

    /** 传输层是否已连通；HTTP 恒为 true */
    get connected() {
        return this.#transport?.connected ?? false;
    }

    async start() {
        const transport = this.#createTransport();
        // 先保存引用：首次连接失败时传输层会自行重连，账号状态由 onOpen 纠正
        this.#transport = transport;
        try {
            await transport.start({
                onEvent: (raw) => this.#onEvent(raw),
                onOpen: () => {
                    // 重连成功后把已知身份重新标在线，否则断过一次就永久显示离线
                    this.reportConnected();
                    // 首次连接失败时这里是唯一一次身份发现机会，必须重试
                    void this.#discoverSelf();
                },
                onClose: () => this.reportDisconnected(),
            });
            if (this.transportKind === Transport.HTTP) {
                // HTTP 没有长连接与 onOpen，启动成功即就绪
                this.reportReady();
                void this.#discoverSelf();
            }
        } catch (error) {
            // 失败原因与后续重连由传输层逐次打印，这里只留排查细节
            logger.debug(`onebot11 首次连接未成功: ${messageOf(error)}`);
        }
        logger.debug(`onebot11 transport=${this.transportKind}, platform=${this.platform}`);
    }

    async stop() {
        const transport = this.#transport;
        this.#transport = null;
        this.#accounts.clear();
        if (transport) await transport.stop();
    }

    async listAccounts() {
        return [...this.#accounts.values()].map((account) => ({ self: { ...account.self }, online: account.online }));
    }

    /**
     * 转发动作（先翻译为 v11，再把响应翻译回 v12）
     * @param {{ action: string, params: Record<string, any>, self: any }} request
     */
    async callAction({ action, params }) {
        if (!this.#transport) {
            throw new AdapterError('onebot11 适配器尚未启动', { retcode: RetCode.NETWORK_ERROR });
        }
        if (!this.capabilities.supportsAction(action)) {
            return {
                status: 'failed',
                retcode: RetCode.UNSUPPORTED_ACTION,
                data: null,
                message: `onebot11 未声明动作 ${action}（可在 config.actions 中补充扩展动作）`,
            };
        }

        const translated = toV11Action(action, params);
        const raw = await this.#transport.send({ action: translated.action, params: translated.params });
        const response = toV12Response(raw);
        if (response.status === 'ok') {
            response.data = adaptResponseData(action, response.data);
        }
        return response;
    }

    #createTransport() {
        const config = this.config;

        if (this.transportKind === Transport.WS_CLIENT) {
            if (!config.url) throw new AdapterError('ws-client 需要 url 配置', { retcode: RetCode.BAD_PARAM });
            return new WsClient({
                url: config.url,
                name: this.id,
                accessToken: config.access_token,
                reconnect: config.reconnect,
            });
        }

        if (this.transportKind === Transport.HTTP) {
            if (!config.url) throw new AdapterError('http 需要 url 配置', { retcode: RetCode.BAD_PARAM });
            return new HttpTransport({
                url: config.url,
                accessToken: config.access_token,
                timeout: config.timeout,
                event_enabled: false,
            });
        }

        throw new AdapterError(`onebot11 不支持的 transport: ${this.transportKind}`, { retcode: RetCode.BAD_PARAM });
    }

    async #onEvent(raw) {
        try {
            const event = toV12Event(raw, { platform: this.platform });
            if (!event) return;

            if (event.self?.user_id) this.#upsert(event.self, true);
            await this.emit(event);
        } catch (error) {
            logger.warn(`事件分发失败: ${error instanceof Error ? error.message : error}`);
        }
    }

    /**
     * 取媒体字节
     *
     * OneBot v11 各实现的 `file` 字段形态不一（直链 / 会话内文件名 / base64），
     * 因此按类型逐个尝试：段里若已带 `qq.url` 优先用它（免一次往返），
     * 否则调对应的下载动作换回可读来源；私聊 / 群文件再走扩展动作换下载地址。
     *
     * @param {any} segment
     * @param {any} [event] 所属事件（取 user_id / group_id 换文件地址）
     * @returns {Promise<Buffer | null>}
     */
    async downloadMedia(segment, event) {
        const data = segment?.data ?? {};
        // 段里自带的直链（NapCat 等会把 url 放进扩展字段）；与 file_id 同值时跳过，避免重复尝试
        const hint = data['qq.url'];
        if (typeof hint === 'string' && /^https?:\/\//i.test(hint) && hint !== data.file_id) {
            const viaHint = await super.downloadMedia({ ...segment, data: { ...data, file_id: hint } });
            if (viaHint) return viaHint;
        }

        const handled = await super.downloadMedia(segment, event);
        if (handled) return handled;

        if (!this.#transport) return null;
        const fileId = data.file_id;
        if (typeof fileId !== 'string' || !fileId) return null;

        const action = DOWNLOAD_ACTION[segment.type];
        if (!action) return null;

        try {
            // 先按标准动作（参数名 file）尝试，失败再试 NapCat 的 file_id 参数
            const candidates = [{ file: fileId }, { file_id: fileId }];
            for (const params of candidates) {
                const raw = await this.#transport.send({ action, params });
                const response = toV12Response(raw);
                if (response.status === 'ok') {
                    const buffer = await this.#resultBuffer(response.data);
                    if (buffer) return buffer;
                }
            }

            // 私聊 / 群文件：用 file_id 换下载地址
            if (segment.type === 'file') {
                const url = await this.#fileUrlOf(fileId, event, data);
                if (url) {
                    const viaUrl = await super.downloadMedia({ type: 'file', data: { file_id: url } });
                    if (viaUrl) return viaUrl;
                }
            }
        } catch (error) {
            logger.debug(`onebot11 下载媒体失败: ${error.message}`);
        }
        return null;
    }

    /** 下载动作的返回数据 → 字节 */
    async #resultBuffer(result) {
        if (!result || typeof result !== 'object') return null;
        // 各实现返回的形态：base64://、file://绝对路径、http 直链、或纯本地文件名
        for (const candidate of [result.base64, result.url, result.file, result.file_path]) {
            if (typeof candidate !== 'string' || !candidate) continue;
            const buffer = await this.#bufferOf(candidate);
            if (buffer) return buffer;
        }
        return null;
    }

    /**
     * 调用实现端扩展动作换取文件下载地址
     *
     * 群文件走 `get_group_file_url`（group_id + file_id + busid），
     * 私聊离线文件走 `get_private_file_url`（user_id + file_id）。
     */
    async #fileUrlOf(fileId, event, data) {
        const groupId = toId(event?.group_id);
        const userId = toId(event?.user_id);
        let attempts = [];
        if (groupId) {
            attempts = [
                { action: 'get_group_file_url', params: { group_id: groupId, file_id: fileId } },
                {
                    action: 'get_group_file_url',
                    params: { group_id: groupId, file_id: fileId, busid: Number(data.busid) || 0 },
                },
            ];
        } else if (userId) {
            attempts = [{ action: 'get_private_file_url', params: { user_id: userId, file_id: fileId } }];
        }
        for (const attempt of attempts) {
            try {
                const raw = await this.#transport.send(attempt);
                const response = toV12Response(raw);
                if (response.status !== 'ok') continue;
                const url = typeof response.data === 'string' ? response.data : response.data?.url;
                if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url;
            } catch (error) {
                logger.debug(`onebot11 ${attempt.action} 失败: ${error.message}`);
            }
        }
        return null;
    }

    /**
     * 把下载动作返回的候选值变成字节
     * @param {string} candidate
     * @returns {Promise<Buffer | null>}
     */
    async #bufferOf(candidate) {
        if (candidate.startsWith('base64://') || candidate.startsWith('data:')) {
            const inline = await super.downloadMedia({ type: 'image', data: { file_id: candidate } });
            return inline;
        }
        if (/^https?:\/\//i.test(candidate)) {
            const viaUrl = await super.downloadMedia({ type: 'image', data: { file_id: candidate } });
            return viaUrl;
        }
        // 部分实现直接给本地绝对路径
        return super.downloadMedia({ type: 'image', data: { file_id: candidate } });
    }

    #upsert(self, online) {
        const key = `${self.platform}:${self.user_id}`;
        const existing = this.#accounts.get(key);
        if (existing) {
            existing.online = online;
            return existing;
        }
        const record = { self: { platform: self.platform, user_id: toId(self.user_id) }, online };
        this.#accounts.set(key, record);
        this.context.discoverAccount?.(record.self);
        return record;
    }

    async #discoverSelf() {
        if (this.#discovering || !this.#transport) return;
        this.#discovering = true;
        try {
            const raw = await this.#transport.send({ action: 'get_login_info', params: {} });
            const response = toV12Response(raw);
            const userId = response.data?.user_id;
            if (response.status === 'ok' && userId !== undefined) {
                this.#upsert({ platform: this.platform, user_id: toId(userId) }, true);
            }
        } catch (error) {
            logger.debug(`get_login_info 失败: ${error instanceof Error ? error.message : error}`);
        } finally {
            this.#discovering = false;
        }
    }
}

export function createOneBot11Adapter(options) {
    return new OneBot11Adapter(options);
}
