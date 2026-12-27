import { mkdirSync } from 'node:fs';
import { messageOf } from '../../shared/util.js';
import path from 'node:path';
import { CONFIG_DIR } from '../../shared/paths.js';
import { PluginError } from '../../shared/errors.js';
import { discoverPlugins, readManifest, resolveDependencies } from './manifest.js';
import { installNewDeps } from '../../shared/deps.js';
import { PluginWatcher } from './watcher.js';
import { PluginHost } from './host.js';
import { PluginInstance, PluginState } from './instance.js';
import { PluginPolicy } from './policy.js';
import { ServiceBroker } from './broker.js';
import { TriggerTable } from '../../event/trigger-table.js';
import { logger } from '../../shared/logger/logger.js';

let generationSeq = 0;

/** 失败后自动重启的退避参数 */
const DEFAULT_RETRY = { attempts: 3, baseDelayMs: 1000, maxDelayMs: 30_000 };

/**
 * 插件管理器
 *
 * 负责发现、依赖解析、加载、启停、蓝绿重载与资源释放。
 * 每个插件跑在自己的 worker 线程里，`terminate()` 就是真正的卸载。
 *
 * 本文件只管编排：启用开关在 `PluginPolicy`，跨插件服务在 `ServiceBroker`，
 * 线程与协议在 `PluginHost`。
 */
export class PluginManager {
    /** @type {Map<string, PluginInstance>} */
    #instances = new Map();
    /** @type {PluginPolicy} */
    #policy;
    /** @type {ServiceBroker} */
    #broker;
    /** 是否已经扫过磁盘（只有首次扫盘才逐行报「已加载」） */
    #scanned = false;
    #disposed = false;
    /** @type {typeof DEFAULT_RETRY} */
    #retryOptions = DEFAULT_RETRY;
    /** @type {PluginWatcher | null} */
    #watcher = null;
    /** 自动重扫是否进行中：期间拒绝手动操作，避免两边同时改同一份实例表 */
    #rescanning = false;
    /** 手动操作计数：指令进行中到来的重扫推迟到指令结束后 */
    #manualOps = 0;
    /** 被推迟的自动重扫 */
    #rescanPending = false;

    constructor(options) {
        this.dirs = options.dirs ?? [];
        this.eventBus = options.eventBus;
        this.dispatcher = options.dispatcher;
        this.accounts = options.accounts;
        // 渲染引擎由 App 创建，这里只转发给宿主
        this.render = options.render ?? null;
        // 全局触发表：插件规则与内核指令都在这里登记，事件只走一条分发路径
        this.triggers = new TriggerTable();
        // 插件规则执行超时（含 AI 对话），与总线分发回调的超时保持一致
        this.triggerTimeoutMs = options.triggerTimeoutMs ?? 120_000;
        // 事件总线只有一个分发者：查表匹配 → 下发 → 等插件回传是否继续
        this.eventBus?.setDispatcher((event, meta) => this.triggers.dispatch(event, meta), {
            timeoutMs: this.triggerTimeoutMs,
        });
        if (options.retry) this.#retryOptions = { ...DEFAULT_RETRY, ...options.retry };
        this.#policy = new PluginPolicy(options.policy ?? {});
        this.#broker = new ServiceBroker((name, method, args) => this.#callService(name, method, args));
    }

    // ── 管理策略 ──────────────────────────────────────

    /** 重扫进行中拒绝手动操作：自动重扫会改同一份实例表，交错会覆盖状态 */
    #assertIdle() {
        if (this.#rescanning) throw new PluginError('插件目录变动重扫进行中，请稍后再试');
    }

    /** 手动操作开始：期间到来的重扫会推迟 */
    #beginManual() {
        this.#manualOps += 1;
    }

    /** 手动操作结束：若期间有被推迟的重扫，现在补上 */
    #endManual() {
        this.#manualOps -= 1;
        if (this.#manualOps > 0 || !this.#rescanPending) return;
        this.#rescanPending = false;
        void this.#rescan();
    }

    /**
     * 手动操作作用域：期间到来的重扫推迟到作用域结束后执行
     *
     * 供跨多次实例操作的批量流程使用（如插件更新：拉取会改动插件目录，
     * 逐个重载期间不能让重扫插进来）。
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async manual(fn) {
        this.#assertIdle();
        this.#beginManual();
        try {
            return await fn();
        } finally {
            this.#endManual();
        }
    }

    /** 某插件是否允许启动（未配置即启用） */
    enabledOf(id) {
        return this.#policy.enabledOf(id);
    }

    /**
     * 插件配置目录：`config/<id>/`
     *
     * 父目录是硬编码常量（`CONFIG_DIR`）。插件数据目录是另一个（`data/<id>/`），
     * 由 SDK 在 `setup` 阶段按插件 ID 算，宿主不经手。
     */
    configDirOf(id) {
        return path.join(CONFIG_DIR, id);
    }

    // ── 宿主与跨插件服务 ──────────────────────────────

    /**
     * 创建插件宿主
     *
     * 每个插件独占一个 worker 线程。
     * @param {any} instance
     */
    async #createHost(instance) {
        const pluginId = instance.id;
        const configDir = this.configDirOf(pluginId);

        // 配置目录先建好：默认配置铺地与 onLoad 里读写配置都依赖它
        mkdirSync(configDir, { recursive: true });

        return new PluginHost({
            pluginId,
            manifest: instance.manifest,
            triggers: this.triggers,
            dispatcher: this.dispatcher,
            accounts: this.accounts,
            render: this.render,
            services: this.#broker,
            triggerTimeoutMs: this.triggerTimeoutMs,
            // 线程非预期退出（包括插件自己调 process.exit(0)）都算崩溃
            onCrash: (error) => void this.#onFailure(instance, error),
        });
    }

    /**
     * 路由一次跨插件服务调用
     *
     * 服务提供方不可用时给出明确错误。
     *
     * 暂停只关事件入口（宿主不再投递事件、定时器停摆），线程与内存状态仍在，
     * 因此暂停中的插件照常对外提供服务。
     *
     * @param {string} name
     * @param {string} method
     * @param {any[]} args
     */
    async #callService(name, method, args) {
        const record = this.#broker.resolve(name);
        if (!record) throw new PluginError(`服务未注册: ${name}`);
        if (!record.methods.includes(method)) {
            throw new PluginError(`服务 ${name} 未提供方法 ${method}`);
        }
        const provider = this.#instances.get(record.pluginId);
        const available =
            provider?.host && (provider.state === PluginState.ACTIVE || provider.state === PluginState.PAUSED);
        if (!available) {
            throw new PluginError(`服务 ${name} 的提供方 ${record.pluginId} 当前不可用`);
        }
        return provider.host.invokeService(name, method, args);
    }

    /**
     * 把「从插件代码里读出来的声明」搬到新清单上
     *
     * 磁盘清单（package.json）只提供标识信息；依赖声明与子类标识
     * 来自插件代码，需显式继承。插件名不继承。
     *
     * @param {any} previous 旧清单
     * @param {any} next 刚从磁盘读到的新清单
     */
    #preserveDeclarations(previous, next) {
        if (!previous) return;
        for (const field of ['provides', 'inject', 'injectOptional']) {
            const value = previous[field];
            if (Array.isArray(value) && value.length) next[field] = [...value];
        }
        // 子类标识与描述来自代码
        if (previous.title) next.title = previous.title;
        if (previous.titles?.length) next.titles = [...previous.titles];
        if (!next.description && previous.description) next.description = previous.description;
    }

    /**
     * 已发现插件清单
     *
     * 只返回可安全外发的字段，不包含磁盘路径。
     */
    list() {
        return [...this.#instances.values()]
            .map((instance) => instance.summary())
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    get(id) {
        return this.#instances.get(id) ?? null;
    }

    /** 扫描目录、加载声明并解析依赖 */
    async discover() {
        // 首次扫盘属于启动流程，逐行报「已加载」；之后只留 debug
        const first = !this.#scanned;
        this.#scanned = true;

        const manifests = await discoverPlugins(this.dirs);
        const knownIds = new Set(this.#instances.keys());

        for (const manifest of manifests) {
            const existing = this.#instances.get(manifest.id);
            if (!existing) continue;
            // 只刷新清单信息，保留运行中的实例与代次；依赖声明来自代码，需保留
            this.#preserveDeclarations(existing.manifest, manifest);
            existing.manifest = manifest;
            // 宿主持有的是构造时那份清单，这里同步
            existing.host?.refresh(manifest);
        }

        // 新增插件先跑一遍依赖安装；失败只记日志，照样注册，缺包由插件加载时报错
        const newPlugins = manifests.filter((manifest) => !knownIds.has(manifest.id));
        await installNewDeps(newPlugins);
        for (const manifest of newPlugins) {
            this.#instances.set(
                manifest.id,
                new PluginInstance({
                    manifest,
                    generation: 0,
                })
            );
        }

        // 依赖声明写在插件代码里，必须先加载模块才能知道 provides / inject
        await this.#preload();
        const current = [...this.#instances.values()].map((instance) => instance.manifest);
        const { missing, cycles } = resolveDependencies(current);

        if (cycles.length) {
            logger.warn(`插件依赖存在环: ${cycles.map((cycle) => cycle.join(' -> ')).join('; ')}`);
        }
        for (const item of missing) {
            logger.warn(`插件 ${item.id} 依赖的服务未提供: ${item.needs.join(', ')}`);
        }

        // 目录中已消失的插件：卸载并移除
        const present = new Set(manifests.map((manifest) => manifest.id));
        for (const [id, instance] of [...this.#instances]) {
            if (present.has(id)) continue;
            this.#cancelRetry(instance);
            // 走 #safeDispose：运行中的插件会先跑 onStop 再释放线程
            await this.#safeDispose(instance);
            instance.state = PluginState.UNLOADED;
            this.#instances.delete(id);
            logger.info(`${id} 目录已移除，已卸载`);
        }

        if (first) {
            if (!manifests.length) {
                logger.info('没有发现任何插件');
            } else {
                // 一个插件一行，只报 ID；完整标题走 debug
                for (const manifest of manifests) {
                    logger.info(`已加载插件 ${manifest.id}`);
                    if (manifest.titles?.length) {
                        logger.debug(`${manifest.id} 包含 ${manifest.titles.join(' / ')}`);
                    }
                }
            }
        } else if (manifests.length) {
            logger.debug(`已加载 ${manifests.length} 个插件: ${manifests.map((m) => m.id).join(', ')}`);
        }
        return this.list();
    }

    /**
     * 按配置启用所有未禁用的插件
     *
     * 严格按依赖拓扑序启动。`inject` 声明的服务无人提供时，
     * 该插件标记 FAILED 并跳过，不阻断其它插件。
     */
    async startEnabled() {
        await this.#preload();

        const { ordered, unroutable } = this.#resolveStartOrder();

        const results = [];
        for (const id of ordered) {
            const instance = this.#instances.get(id);
            if (!instance) continue;
            const started = await this.#startOne(instance, unroutable);
            if (started) results.push(started);
        }

        if (results.length) {
            logger.debug(`本轮启动 ${results.length} 个: ${results.map((item) => item.id).join(', ')}`);
        }
        return results;
    }

    /**
     * 算出启动拓扑序与缺口服务
     *
     * `resolveDependencies` 只覆盖有清单的插件，这里补齐兜底。
     */
    #resolveStartOrder() {
        const instances = [...this.#instances.values()];
        const { order, missing, cycles } = resolveDependencies(instances.map((instance) => instance.manifest));

        if (cycles.length) {
            logger.error(`插件依赖存在环，启动顺序无法保证: ${cycles.map((cycle) => cycle.join(' -> ')).join('; ')}`);
        }

        /** @type {Map<string, string[]>} 插件 id → 无人提供的服务 */
        const unroutable = new Map();
        for (const item of missing) {
            unroutable.set(item.id, [...(unroutable.get(item.id) ?? []), ...item.needs]);
        }

        const ordered = [...order];
        const seen = new Set(ordered);
        for (const instance of instances) {
            if (seen.has(instance.id)) continue;
            seen.add(instance.id);
            ordered.push(instance.id);
        }
        return { ordered, unroutable };
    }

    /**
     * 启动单个插件
     *
     * 单个失败不拖垮其余插件，异常在这里吞掉并记日志。
     * @returns {Promise<any | null>} 未启动时返回 null
     */
    async #startOne(instance, unroutable) {
        const id = instance.id;

        // 已在运行的插件不参与本轮判定，避免重新扫描时无故下线
        if (instance.state === PluginState.ACTIVE || instance.state === PluginState.PAUSED) return null;
        // 已停用（配置关闭或手动 disable）的插件不因重新扫描被拉起
        if (instance.state === PluginState.DISABLED) return null;
        // 失败实例由退避重试接管，重新扫描不重复拉起，也不会重置退避计数
        if (instance.state === PluginState.FAILED) return null;

        if (!this.enabledOf(id)) {
            instance.state = PluginState.DISABLED;
            logger.debug(`${id} 已停用，跳过`);
            return null;
        }

        const missingServices = unroutable.get(id);
        if (missingServices?.length) {
            const detail = new PluginError(`缺少依赖服务: ${missingServices.join(', ')}`);
            await this.#onFailure(instance, detail);
            logger.error(`${id} 未启动，${detail.message}`);
            return null;
        }

        try {
            const started = await this.#enableInstance(id);
            logger.info(`${id} 已初始化完毕`);
            return started;
        } catch (error) {
            logger.error(`${id} 启动失败: ${messageOf(error)}`);
            return null;
        }
    }

    /**
     * 预加载：只 import 模块、读取插件声明的 provides / inject
     *
     * 依赖排序必须发生在 setup 之前，而依赖声明在插件代码里，
     * 所以先加载模块拿到声明，再按拓扑序 setup + start。
     */
    async #preload() {
        for (const instance of this.#instances.values()) {
            if (instance.host) continue;
            if (instance.state !== PluginState.RESOLVED) continue;
            if (!this.enabledOf(instance.id)) continue;

            try {
                await this.#preloadOne(instance);
            } catch (error) {
                await this.#onFailure(instance, error);
                logger.error(`插件 ${instance.id} 预加载失败: ${instance.error}`);
            }
        }
    }

    /**
     * 加载单个插件并回填代码里声明的信息
     * @param {any} instance
     */
    async #preloadOne(instance) {
        instance.host = await this.#createHost(instance);
        try {
            await instance.host.load();
        } catch (error) {
            await this.#safeDispose(instance);
            throw error;
        }

        const declared = instance.host.declares?.() ?? {};
        // 插件名（ID）与描述只来自 package.json，代码只提供子类标识
        if (declared.titles?.length) instance.manifest.titles = declared.titles;
        if (declared.title) instance.manifest.title = declared.title;
        if (declared.dsc && !instance.manifest.description) instance.manifest.description = declared.dsc;
        if (declared.provides?.length) instance.manifest.provides = declared.provides;
        if (declared.inject?.length) instance.manifest.inject = declared.inject;
        if (declared.injectOptional?.length) instance.manifest.injectOptional = declared.injectOptional;
    }

    /**
     * 标记失败并按退避策略安排重启
     *
     * 重试用尽后停在 FAILED，等 `/plugin reload` 或重启进程。
     * @param {any} instance
     * @param {unknown} error
     */
    async #onFailure(instance, error) {
        instance.state = PluginState.FAILED;
        instance.error = messageOf(error);
        await this.#safeDispose(instance);

        if (this.#disposed || instance.exhausted) return;

        // 服务名冲突不是瞬时故障：重试必然再次撞上同一个占用者，直接停在 failed
        if (error?.code === 'ERR_SERVICE_CONFLICT') {
            instance.exhausted = true;
            logger.error(`插件 ${instance.id} 因服务名冲突停止启动: ${instance.error}`);
            return;
        }

        const { attempts, baseDelayMs, maxDelayMs } = this.#retryOptions;
        if (instance.retries >= attempts) {
            instance.exhausted = true;
            logger.error(`插件 ${instance.id} 重试 ${instance.retries} 次仍失败，停止自动重启`);
            return;
        }
        if (instance.retryTimer) return;

        instance.retries += 1;
        const delay = Math.min(baseDelayMs * 2 ** (instance.retries - 1), maxDelayMs);
        instance.retryTimer = setTimeout(() => {
            instance.retryTimer = null;
            void this.#retry(instance.id);
        }, delay);
        // 等待重试不应拖住进程退出
        instance.retryTimer.unref?.();
        logger.warn(`插件 ${instance.id} 将在 ${delay}ms 后重试（第 ${instance.retries} 次）`);
    }

    /** 一次退避重启：重新加载 → 启动 */
    async #retry(id) {
        const instance = this.#instances.get(id);
        if (!instance || instance.state !== PluginState.FAILED) return;
        if (!this.enabledOf(id)) return;

        // 依赖服务在运行期才注册，重试前按真实注册状态复查一次
        const lacking = (instance.manifest.inject ?? []).filter((name) => !this.#broker.resolve(name));
        if (lacking.length) {
            await this.#onFailure(instance, new PluginError(`缺少依赖服务: ${lacking.join(', ')}`));
            return;
        }

        try {
            if (!instance.host) await this.#preloadOne(instance);
            await this.#enableInstance(id);
            instance.retries = 0;
            instance.error = null;
            logger.info(`插件 ${id} 已恢复`);
        } catch {
            // enable() 内部已走 #onFailure，会继续排下一次
        }
    }

    #cancelRetry(instance) {
        if (!instance.retryTimer) return;
        clearTimeout(instance.retryTimer);
        instance.retryTimer = null;
    }

    /**
     * 启用插件：`load`（已预加载则跳过）→ `setup` → `start`
     *
     * 预加载阶段已建好宿主的实例就地启动；
     * 没宿主时（如停用后重新启用）才新建实例并递增代次。
     * 已暂停的插件只恢复事件入口，不重建宿主。
     * @param {string} id
     */
    async enable(id) {
        this.#assertIdle();
        this.#beginManual();
        try {
            return await this.#enableInstance(id);
        } finally {
            this.#endManual();
        }
    }

    async #enableInstance(id) {
        const current = this.#instances.get(id);
        if (!current) throw new PluginError(`未知的插件: ${id}`);
        if (current.state === PluginState.ACTIVE) return current;
        if (current.state === PluginState.PAUSED) return this.#resumeInstance(id);

        const target = current.host
            ? current
            : new PluginInstance({ manifest: current.manifest, generation: (generationSeq += 1) });

        try {
            await this.#boot(target);
        } catch (error) {
            await this.#onFailure(target, error);
            logger.error(`插件 ${id} 启用失败: ${target.error}`);
            throw new PluginError(`插件 ${id} 启用失败: ${target.error}`, { cause: error });
        }

        // 新建的实例才需要写回表；就地启动的那个本来就在表里
        if (target !== current) this.#instances.set(target.id, target);
        return target;
    }

    /** 加载 → setup → start（宿主已预加载时跳过 load） */
    async #boot(instance, activate = true) {
        if (!instance.host) {
            instance.host = await this.#createHost(instance);
            await instance.host.load();
            instance.state = PluginState.LOADED;
        }

        await instance.host.setup();
        instance.state = PluginState.STARTED;

        // 蓝绿重载：新实例静音启动，等旧实例停完由 #swap 开闸
        await instance.host.start(activate);
        instance.state = PluginState.ACTIVE;
        return instance;
    }

    /**
     * 原子切换：旧实例完全停用后，再开新实例的事件入口
     *
     * 新实例由 `#boot(…, false)` 静音启动，不存在两个 worker 同时收事件的窗口。
     */
    async #swap(previous, next) {
        this.#instances.set(next.id, next);

        if (previous && previous !== next) {
            this.#cancelRetry(previous);
            await this.#safeDispose(previous); // 内部先 onStop 再 dispose
            previous.state = PluginState.UNLOADED;
        }
        next.host?.setEnabled(true);
    }

    /**
     * 释放宿主：先补 `onStop` 再 `dispose`
     *
     * `dispose` 只清本线程内的规则、定时器与浏览器，不跑 `onStop`，
     * 因此只要 `onStart` 跑过（`host.started`），就必须先补一次 `onStop`。
     * `stop()` 自身幂等。
     */
    async #safeDispose(instance) {
        const host = instance.host;
        instance.host = null;
        if (!host) return;
        try {
            if (host.started) await host.stop();
        } catch (error) {
            logger.warn(`插件 ${instance.id} 停用失败: ${messageOf(error)}`);
        }
        try {
            await host.dispose();
        } catch (error) {
            logger.warn(`插件 ${instance.id} 释放资源失败: ${messageOf(error)}`);
        }
    }

    /** 停用插件：关闸 → `onStop` → 释放线程 */
    async disable(id) {
        this.#assertIdle();
        this.#beginManual();
        try {
            return await this.#disableInstance(id);
        } finally {
            this.#endManual();
        }
    }

    async #disableInstance(id) {
        const instance = this.#instances.get(id);
        if (!instance) throw new PluginError(`未知的插件: ${id}`);

        this.#cancelRetry(instance);
        instance.state = PluginState.DRAINING;
        instance.host?.setEnabled(false);
        await this.#safeDispose(instance); // 内部会先 onStop 再 dispose

        instance.state = PluginState.DISABLED;
        // 人工停用会重置退避计数
        instance.retries = 0;
        instance.exhausted = false;
        return instance;
    }

    /**
     * 暂停：关闸并让插件清理自有资源（`onPause`），不释放线程
     *
     * 保留已加载的模块与内存状态。恢复用 `resume`，不重跑 `onLoad` / `onStart`。
     * @param {string} id
     */
    pause(id) {
        this.#assertIdle();
        this.#beginManual();
        try {
            const instance = this.#instances.get(id);
            if (!instance) throw new PluginError(`未知的插件: ${id}`);
            if (instance.state !== PluginState.ACTIVE) return instance;

            instance.host?.pause();
            instance.state = PluginState.PAUSED;
            return instance;
        } finally {
            this.#endManual();
        }
    }

    /**
     * 恢复被暂停的插件
     *
     * 宿主先把 `onResume` 跑完、插件回报就绪后才开事件闸门；
     * 开闸失败（线程不可用或超时）时仍标记为 active，但不会有事件进来。
     */
    async resume(id) {
        this.#assertIdle();
        this.#beginManual();
        try {
            return await this.#resumeInstance(id);
        } finally {
            this.#endManual();
        }
    }

    async #resumeInstance(id) {
        const instance = this.#instances.get(id);
        if (!instance) throw new PluginError(`未知的插件: ${id}`);
        if (instance.state !== PluginState.PAUSED) return instance;

        await instance.host?.resume();
        instance.state = PluginState.ACTIVE;
        return instance;
    }

    /**
     * 蓝绿重载
     * @param {string} id
     */
    async reload(id) {
        this.#assertIdle();
        this.#beginManual();
        try {
            return await this.#reloadInstance(id);
        } finally {
            this.#endManual();
        }
    }

    async #reloadInstance(id) {
        const instance = this.#instances.get(id);
        if (!instance) throw new PluginError(`未知的插件: ${id}`);

        const fresh = await readManifest(instance.manifest.dir).catch(() => null);
        if (fresh) {
            // 同 discover：磁盘清单不含代码里声明的 provides / inject
            this.#preserveDeclarations(instance.manifest, fresh);
            instance.manifest = fresh;
        }

        // 配置里停用的插件不因「重载」被启动
        if (!this.enabledOf(id)) {
            logger.debug(`${id} 已停用，重载只刷新清单`);
            return instance;
        }

        const next = new PluginInstance({
            manifest: instance.manifest,
            generation: (generationSeq += 1),
        });

        try {
            await this.#boot(next, false); // 先不上报事件，等 #swap 切完再开
        } catch (error) {
            await this.#onFailure(next, error);
            logger.error(`插件 ${id} 重载失败，保留旧实例: ${next.error}`);
            throw new PluginError(`插件 ${id} 重载失败: ${next.error}`, { cause: error });
        }

        await this.#swap(instance, next);
        return next;
    }

    /**
     * 监听插件目录变动，触发重新扫描
     *
     * 只把「顶层插件目录增删」与「其下 package.json 变动」当作变化，
     * 插件内部文件（src/、node_modules/、temp/ 等）的写入忽略。
     * 重扫只做比对：新增的装依赖并注册启动，消失的卸载，运行中的实例不动。
     * 节流与合并由 `PluginWatcher` 负责。
     *
     * @param {{ intervalMs?: number, debounceMs?: number }} [options] 透传给 `PluginWatcher`
     */
    watch(options = {}) {
        if (this.#watcher) return this;
        this.#watcher = new PluginWatcher({
            ...options,
            dirs: this.dirs,
            onRescan: () => this.#rescan(),
        }).start();
        return this;
    }

    async #rescan() {
        if (this.#disposed || this.#rescanning) return;
        // 手动指令优先：指令进行中时推迟到指令结束后再扫
        if (this.#manualOps > 0) {
            this.#rescanPending = true;
            return;
        }
        this.#rescanning = true;
        try {
            await this.discover();
            if (this.#disposed) return;
            await this.startEnabled();
        } catch (error) {
            logger.warn(`插件目录变动后重新扫描失败: ${messageOf(error)}`);
        } finally {
            this.#rescanning = false;
        }
    }

    /** 优雅关闭：逆序停止全部插件 */
    async shutdown() {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#watcher?.stop();
        this.#watcher = null;

        // 不能只关 ACTIVE/STARTED：预加载阶段就已创建宿主（worker 线程是真资源）
        const instances = [...this.#instances.values()].reverse();
        for (const instance of instances) {
            this.#cancelRetry(instance);
            const running =
                instance.state === PluginState.ACTIVE ||
                instance.state === PluginState.STARTED ||
                instance.state === PluginState.PAUSED;
            try {
                if (running) await this.#disableInstance(instance.id);
                else if (instance.host) await this.#safeDispose(instance);
            } catch (error) {
                logger.warn(`关闭插件 ${instance.id} 失败: ${messageOf(error)}`);
            }
        }
        this.triggers.clear();
    }
}
