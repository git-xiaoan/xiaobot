import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import { messageOf } from '../../shared/util.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { CONFIG_DIR, DATA_DIR, TEMP_DIR } from '../../shared/paths.js';
import { PluginError } from '../../shared/errors.js';
import { logger } from '../../shared/logger/logger.js';
import { extractText } from '../../shared/message/message.js';

/** worker 入口用真实路径：与主进程模块 URL 保持一致，否则同一文件会被加载两份 */
const RUNTIME = fs.realpathSync.native(fileURLToPath(new URL('./runtime.js', import.meta.url)));

/** 允许转发的日志级别，防止 worker 伪造出 log4js 不认识的名字 */
const LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

/**
 * 插件宿主
 *
 * 每个插件独占一个 `worker_threads` 线程：独立堆、独立事件循环、独立模块图。
 * `terminate()` 丢弃整个 isolate，热重载不留旧模块；插件死循环 / OOM 只影响自己。
 *
 * 跨边界能力走协议：内核发 `call` / `event` / 启停 / 服务请求，worker 回
 * `result` / `log` / 服务注册与响应 / `rpc`。
 *
 * `pause` / `resume` 才表示语义上的暂停与恢复，对应插件的 `onPause` / `onResume`。
 * 恢复时闸门保持关闭，等 worker 回报 `resumed` 再打开。
 *
 * 能力与事件都不做框架侧限制：插件能调用所有动作、读写存储、
 * 收到全部事件，由插件自己决定怎么用。
 */
export class PluginHost {
    #worker = null;
    #seq = 0;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    #pending = new Map();
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    #servicePending = new Map();
    #enabled = false;
    /** 是否已进入过 start（`onStart` 跑过） */
    #started = false;
    /** @type {Array<() => void>} 触发表注销函数 */
    #releases = [];
    /** 插件上报的触发描述（匹配与仲裁由框架侧完成） */
    #triggers = [];
    #disposed = false;
    /** 恢复等待：worker 回报 `resumed` 时兑现 */
    #resumeWaiter = null;
    #resumeTimer = null;
    /** 是否由自己发起的终止：非预期退出（含 code=0）都当崩溃 */
    #terminating = false;
    /** setup 期间的服务注册冲突：留给 setup() 结束后抛出 */
    #serviceError = null;
    /** 上一次下发给插件的账号快照版本，避免每条事件重复序列化全部账号 */
    #accountsRevision = -1;
    #declared = {
        title: '',
        titles: [],
        dsc: '',
        provides: [],
        inject: [],
        injectOptional: [],
    };

    /**
     * @param {{
     *   pluginId: string, manifest: any,
     *   triggers: import('../../event/trigger-table.js').TriggerTable,
     *   dispatcher: any, accounts: any,
     *   render: { capture: (url: string, settings: any, owner: string) => Promise<Buffer> },
     *   services: {
     *     register: (host: PluginHost, name: string, methods: string[]) => void,
     *     unregister: (host: PluginHost, name: string) => void,
     *     unregisterOwner: (host: PluginHost) => void,
     *     resolve: (name: string) => { pluginId: string, methods: string[] } | null,
     *     call: (name: string, method: string, args: any[]) => Promise<any>,
     *   },
     *   timeoutMs?: number, triggerTimeoutMs?: number, onCrash?: (error: Error) => void,
     * }} options
     */
    constructor(options) {
        this.pluginId = options.pluginId;
        this.manifest = options.manifest;
        // 插件配置目录：`config/<插件 ID>/`（父目录是硬编码常量）
        this.configDir = path.join(CONFIG_DIR, this.pluginId);
        // 插件数据目录：`data/<插件 ID>/`，与 configDir 对称
        this.dataDir = path.join(DATA_DIR, this.pluginId);
        // 插件临时目录：`temp/<插件 ID>/`，可随时清空
        this.tempDir = path.join(TEMP_DIR, this.pluginId);
        this.triggers = options.triggers;
        this.dispatcher = options.dispatcher;
        this.accounts = options.accounts;
        // 渲染引擎在主进程唯一持有，这里只是转发
        this.render = options.render ?? null;
        this.services = options.services;
        this.timeoutMs = options.timeoutMs ?? 15_000;
        // 规则执行要等插件跑完（对话可能调模型），比管理类调用宽松得多
        this.triggerTimeoutMs = options.triggerTimeoutMs ?? 120_000;
        this.onCrash = options.onCrash ?? null;
    }

    /** 插件声明的 provides / inject，供依赖排序使用 */
    declares() {
        return this.#declared;
    }

    get enabled() {
        return this.#enabled;
    }

    /** 是否已 start（`onStart` 跑过） */
    get started() {
        return this.#started;
    }

    /**
     * 换一份清单
     *
     * 已下发给 worker 的 `ctx.meta` 不会随之更新。
     * @param {any} manifest
     */
    refresh(manifest) {
        this.manifest = manifest;
        return this;
    }

    // ── 生命周期 ────────────────────────────────────────────

    /**
     * 下发给 worker 的全部资源
     *
     * `load` / `setup` 用同一份：所有路径与快照在 `import()` 之前就能算出来，
     * 两阶段下发同一份，也让「只调 setup」的测试路径拿到完全相同的结果。
     */
    #resources() {
        return {
            entry: fs.realpathSync.native(this.manifest.entry),
            pluginId: this.pluginId,
            pluginDir: this.manifest.dir,
            configDir: this.configDir,
            dataDir: this.dataDir,
            tempDir: this.tempDir,
            meta: this.manifest.toJSON(),
            accounts: this.accounts.list().map((account) => account.toJSON()),
        };
    }

    async load() {
        this.#spawn();
        // 一次性把宿主知道的一切交给 worker：SDK 会在 `import()` 插件之前就配好，
        // 插件模块顶层（`src/**` 的工具函数）可直接用，不必自己再拼路径或等 onLoad。
        const declared = await this.#call('load', this.#resources());
        if (declared && typeof declared === 'object') {
            this.#declared = {
                title: declared.title ?? '',
                titles: declared.titles ?? [],
                dsc: declared.dsc ?? '',
                provides: declared.provides ?? [],
                inject: declared.inject ?? [],
                injectOptional: declared.injectOptional ?? [],
            };
        }
        return this;
    }

    async setup() {
        const declared = await this.#call('setup', this.#resources());
        // 服务注册冲突：不再往下走，直接让启用失败（比当成崩溃重试更准确）
        if (this.#serviceError) {
            const error = this.#serviceError;
            this.#serviceError = null;
            throw error;
        }
        if (declared && typeof declared === 'object' && Array.isArray(declared.triggers)) {
            this.#triggers = declared.triggers;
        }
        this.#accountsRevision = this.accounts.revision;

        this.#registerTriggers();
        return this;
    }

    /**
     * 启动插件
     *
     * `activate` 为假时不开放事件入口（`onStart` 期间也不收事件），
     * 蓝绿重载靠它避免新旧 worker 同时处理同一条消息。
     * @param {boolean} [activate]
     */
    async start(activate = true) {
        // 先置位再调 worker：`onStart` 抛错时上层仍会补一次 `onStop` 收尾
        this.#started = true;
        this.#enabled = Boolean(activate);
        await this.#call('start', { active: this.#enabled });
        return this;
    }

    /**
     * 停止插件
     *
     * 先关事件入口再让插件收尾：drain 期间不再投递新事件，
     * 但插件仍可完成在途处理。
     */
    async stop() {
        this.#enabled = false;
        this.#started = false;
        if (!this.#worker) return;
        try {
            await this.#call('stop', {}, 5000);
        } catch (error) {
            logger.warn(`${this.pluginId} stop 失败: ${messageOf(error)}`);
        }
    }

    async dispose() {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#enabled = false;
        this.#releaseTriggers();
        this.services?.unregisterOwner(this);

        if (!this.#worker) return;
        try {
            await this.#call('dispose', {}, 3000);
        } catch {
            // 终止时不强求优雅
        }
        await this.#terminate();
    }

    /**
     * 开 / 关 worker 的事件入口
     *
     * 只切闸门，不碰插件状态：蓝绿重载的静音启动、停用前的 drain 都用它。
     * 语义上的暂停请用 `pause()` / `resume()`。
     */
    setEnabled(value) {
        this.#enabled = Boolean(value);
        if (!this.#worker) return;
        try {
            this.#post({ kind: 'enabled', value: this.#enabled });
        } catch {
            // worker 已结束
        }
    }

    /**
     * 暂停：关闸之后让插件清理自有资源
     *
     * 关闸是立即的（之后不再投递事件），清理在 worker 侧异步跑。
     */
    pause() {
        this.#enabled = false;
        if (!this.#worker) return;
        try {
            this.#post({ kind: 'pause' });
        } catch {
            // worker 已结束
        }
    }

    /**
     * 恢复：插件重建资源完成后才开闸
     *
     * 闸门保持关闭，等 worker 回报 `resumed` 再打开，
     * 避免事件在 `onResume` 执行期间到达。
     *
     * @returns {Promise<boolean>} 是否在超时前开闸
     */
    resume() {
        if (!this.#worker) return Promise.resolve(false);
        // 上一个等待还没兑现时先它让位，否则它的 Promise 永远等不到
        if (this.#resumeWaiter) this.#settleResume(false);
        return new Promise((resolve) => {
            this.#resumeWaiter = resolve;
            this.#resumeTimer =
                this.timeoutMs > 0
                    ? setTimeout(() => {
                          logger.warn(`${this.pluginId} 恢复超时（${this.timeoutMs}ms），待 worker 回报后再开闸`);
                          this.#settleResume(false);
                      }, this.timeoutMs)
                    : null;
            try {
                this.#post({ kind: 'resume' });
            } catch {
                this.#settleResume(false);
            }
        });
    }

    /**
     * 兑换恢复等待
     * @param {boolean} opened
     */
    #settleResume(opened) {
        const waiter = this.#resumeWaiter;
        this.#resumeWaiter = null;
        if (this.#resumeTimer) clearTimeout(this.#resumeTimer);
        this.#resumeTimer = null;
        waiter?.(opened);
    }

    /**
     * 调用本插件对外提供的服务方法
     *
     * 参数与返回值必须是 structured-clone 可序列化的值。
     * @param {string} name
     * @param {string} method
     * @param {any[]} args
     */
    invokeService(name, method, args) {
        const id = ++this.#seq;
        // 先发送后登记：`postMessage` 同步投递，回执最早下一个事件循环才到，不存在抢跑
        this.#post({ kind: 'service-req', id, name, method, args });
        return new Promise((resolve, reject) => {
            const timer =
                this.timeoutMs > 0
                    ? setTimeout(() => {
                          this.#servicePending.delete(id);
                          reject(new PluginError(`服务 ${name}.${method} 调用超时（${this.timeoutMs}ms）`));
                      }, this.timeoutMs)
                    : null;
            this.#servicePending.set(id, { resolve, reject, timer });
        });
    }

    // ── 消息 ────────────────────────────────────────────────

    #spawn() {
        const worker = new Worker(RUNTIME, {
            name: `plugin:${this.pluginId}`,
            // 接管子线程输出：不接管时 worker 的 console 会直接写父进程 stdout，
            // 同一条日志于是既有结构化通路又有裸文本通路
            stdout: true,
            stderr: true,
        });
        this.#worker = worker;

        // stdout 无法区分 info/debug/warn，统一按 info；stderr 统一按 error
        this.#pipeOutput(worker.stdout, 'info');
        this.#pipeOutput(worker.stderr, 'error');

        worker.on('message', (message) => {
            // 消息处理绝不能产生未处理拒绝：边界层抛错会打死整个内核进程
            this.#handleMessage(message).catch((error) => {
                logger.error(`${this.pluginId} 消息处理失败: ${messageOf(error)}`);
            });
        });

        worker.on('error', (error) => {
            logger.error(`${this.pluginId} 崩溃: ${error.stack ?? error.message}`);
            this.#failPending(error);
            this.onCrash?.(error);
        });

        worker.on('exit', (code) => {
            // 只有自己调起的终止（dispose / 重启）才是正常的；插件里的 process.exit(0) 也算崩溃
            if (this.#terminating) return;
            const error = new PluginError(`插件 ${this.pluginId} 意外退出（code=${code}）`);
            this.#failPending(error);
            this.onCrash?.(error);
        });
    }

    /**
     * 把子线程的输出流接到日志器
     *
     * 覆盖 `process.stdout.write` 与第三方库的裸写。按行切分：
     * chunk 边界可能在行中间。
     * @param {import('node:stream').Readable | null} stream
     * @param {string} level 该流对应的级别
     */
    #pipeOutput(stream, level) {
        if (!stream) return;
        let rest = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop() ?? ''; // 最后一段可能不完整，留到下一个 chunk
            for (const line of lines) {
                this.#writeEscaped(level, line);
            }
        });
        // 线程结束时的残留（末行没有换行符）也要输出，否则最后一条会丢
        stream.on('end', () => {
            this.#writeEscaped(level, rest);
            rest = '';
        });
    }

    /**
     * 输出一条逃逸日志（补插件 ID 前缀）
     * @param {string} level @param {string} line
     */
    #writeEscaped(level, line) {
        const text = line.replace(/\r$/, '');
        if (text.trim()) logger[level](`${this.pluginId} ${text}`);
    }

    async #terminate() {
        const worker = this.#worker;
        this.#worker = null;
        this.#terminating = true;
        this.#failPending(new PluginError(`插件 ${this.pluginId} 已终止`));
        this.#settleResume(false);
        if (worker) await worker.terminate();
    }

    #failPending(error) {
        for (const map of [this.#pending, this.#servicePending]) {
            const entries = [...map.values()];
            map.clear();
            for (const entry of entries) {
                if (entry.timer) clearTimeout(entry.timer);
                entry.reject(error);
            }
        }
    }

    /**
     * 向 worker 发消息
     * @param {any} message
     * @param {ArrayBuffer[]} [transferList] 转移所有权的缓冲区
     */
    #post(message, transferList) {
        const worker = this.#worker;
        if (!worker) throw new PluginError(`插件 ${this.pluginId} 未启动`);
        if (transferList?.length) worker.postMessage(message, transferList);
        else worker.postMessage(message);
    }

    #call(method, payload, timeoutMs = this.timeoutMs) {
        const id = ++this.#seq;
        // 先发送后登记：发送失败时直接抛给调用方，不会留下无人认领的 pending
        this.#post({ kind: 'call', id, method, payload });
        return new Promise((resolve, reject) => {
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          this.#pending.delete(id);
                          reject(new PluginError(`插件 ${this.pluginId} 的 ${method} 超时（${timeoutMs}ms）`));
                      }, timeoutMs)
                    : null;
            this.#pending.set(id, { resolve, reject, timer });
        });
    }

    async #handleMessage(message) {
        if (!message || typeof message !== 'object') return;

        switch (message.kind) {
            case 'result': {
                const entry = this.#pending.get(message.id);
                if (!entry) return;
                this.#pending.delete(message.id);
                if (entry.timer) clearTimeout(entry.timer);
                if (message.ok) entry.resolve(message.value);
                else entry.reject(new PluginError(message.error ?? 'worker 调用失败'));
                return;
            }
            case 'service-res': {
                const entry = this.#servicePending.get(message.id);
                if (!entry) return;
                this.#servicePending.delete(message.id);
                if (entry.timer) clearTimeout(entry.timer);
                if (message.ok) entry.resolve(message.value);
                else entry.reject(new PluginError(message.error ?? '服务调用失败'));
                return;
            }
            case 'log': {
                if (!LOG_LEVELS.has(message.level)) return;
                // 内容由 worker 侧写好（插件自己标归属），这里只管输出
                if (message.file === false) logger.display(message.message);
                else logger[message.level](message.message);
                return;
            }
            case 'service-reg': {
                const methods = message.methods ?? [];
                try {
                    if (methods.length) this.services?.register(this, message.name, methods);
                    else this.services?.unregister(this, message.name);
                } catch (error) {
                    const conflict = error instanceof Error ? error : new PluginError(String(error));
                    logger.error(`${this.pluginId} 注册服务 ${message.name} 失败: ${conflict.message}`);
                    // setup 期间的冲突交给 setup() 抛出；已启动后的动态注册只能按失败处理
                    if (this.#started) this.onCrash?.(conflict);
                    else this.#serviceError = conflict;
                }
                return;
            }
            case 'resumed': {
                // 插件的 onResume 与定时任务已就绪，这时才开闸
                this.#enabled = true;
                // 超时后才到的回报也要走这里：插件确实就绪了，开闸是对的
                this.#settleResume(true);
                return;
            }
            case 'rpc': {
                const { requestId, method, args } = message;
                // worker 已结束时回执发不出去：worker 侧请求由自身超时兜底
                const reply = (payload, transferList) => {
                    try {
                        this.#post({ kind: 'rpc-result', requestId, ...payload }, transferList);
                    } catch {
                        // worker 已结束
                    }
                };
                try {
                    const value = await this.#handleRpc(method, args ?? {});
                    // 出图结果是独占的连续内存：转移所有权可省掉一次跨线程克隆
                    if (Buffer.isBuffer(value)) {
                        const bytes = new Uint8Array(value);
                        reply({ ok: true, value: bytes }, [bytes.buffer]);
                    } else {
                        reply({ ok: true, value });
                    }
                } catch (error) {
                    reply({ ok: false, error: messageOf(error) });
                }
                return;
            }
            default:
                return;
        }
    }

    async #handleRpc(method, args) {
        switch (method) {
            case 'action': {
                // 归属强制为 Plugin，不信任 worker 传来的 origin
                return this.dispatcher.call({ ...args, origin: 'Plugin' });
            }
            case 'render': {
                if (!this.render) throw new PluginError('渲染服务不可用');
                return this.render.capture(args.url, args.settings ?? {}, this.pluginId);
            }
            case 'service.resolve': {
                return this.services?.resolve(args.name) ?? null;
            }
            case 'service.call': {
                return this.services.call(args.name, args.method, args.args ?? []);
            }
            default:
                throw new PluginError(`未知的 RPC 方法: ${method}`);
        }
    }

    /**
     * 把本插件的规则登记进全局触发表
     *
     * 匹配条件（event 过滤 + 正则）在内核本地完成，未命中不会惊动插件线程；
     * 命中后下发给插件并等它回执，由插件决定要不要继续传递：
     *   `true`  = 允许继续给下一个插件
     *   `false` = 不传递
     * 超时或线程崩溃一律按「不传递」处理。
     */
    #registerTriggers() {
        this.#releaseTriggers();

        for (const trigger of this.#triggers) {
            const regex = new RegExp(trigger.source, trigger.flags);
            this.#releases.push(
                this.triggers.add({
                    owner: this.pluginId,
                    label: `${this.pluginId}#${trigger.index}`,
                    priority: trigger.priority,
                    filter: trigger.event,
                    test: (event) => {
                        if (!this.#enabled) return null;
                        const match = regex.exec(extractText(event.message ?? []));
                        if (!match) return null;
                        return { match: [...match], groups: match.groups ?? null };
                    },
                    handler: async (event, meta, detail) => {
                        const payload = this.#payload(event, meta);
                        payload.index = trigger.index;
                        payload.match = detail.match;
                        payload.groups = detail.groups;
                        try {
                            return (await this.#call('trigger', payload, this.triggerTimeoutMs)) === true;
                        } catch (error) {
                            // 超时 / 崩溃：按不传递处理，避免下游插件被误触发
                            logger.warn(`${this.pluginId}#${trigger.index} 未按时返回，停止传递: ${messageOf(error)}`);
                            return false;
                        }
                    },
                })
            );
        }
    }

    /** 触发包：账号快照只在变更后附带 */
    #payload(event, meta) {
        const account = this.accounts.getBySelf(event.self);
        const payload = {
            event,
            meta,
            account: account ? account.toJSON() : null,
        };
        if (this.accounts.revision !== this.#accountsRevision) {
            this.#accountsRevision = this.accounts.revision;
            payload.accounts = this.accounts.list().map((item) => item.toJSON());
        }
        return payload;
    }

    /** 注销全部触发器 */
    #releaseTriggers() {
        for (const off of this.#releases) {
            try {
                off();
            } catch {
                // 单个注销失败不影响其它
            }
        }
        this.#releases = [];
    }
}
