import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, readLayers } from '../../src/core/config/reader.js';
import { collectErrors, deepMerge, normalize, substituteEnv } from '../../src/core/config/schema.js';
import { Config, CONFIG_PLANS } from '../../src/core/config/config.js';
import { isValidPlatform } from '../../src/shared/validate.js';
import { makeTempDir } from '../helpers/temp-dir.js';
import { DEFAULTS_DIR, PLUGINS_DIR } from '../../src/shared/paths.js';
import { ConfigError } from '../../src/shared/errors.js';
import { copyMissingConfigFiles } from '../../src/core/config/files.js';

/** 本轮创建的临时目录，文件结束时统一清理 */
const tempDirs = [];

test.after(async () => {
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
});

async function tempDir(prefix) {
    const dir = await makeTempDir(prefix);
    tempDirs.push(dir);
    return dir;
}

/**
 * 造一个假项目根，返回 { defaults, user } 两个路径
 *
 * 生产代码的目录是硬编码常量（`shared/paths.js`），`Config` 不接受注入。
 * 因此这里不造 `Config`，而是把两个目录直接交给 `readLayers` ——
 * “读哪些层”本来就是那份逻辑的入参，不是可配置路径。
 */
async function fakeProject(prefix) {
    const root = await makeTempDir(prefix);
    tempDirs.push(root);
    const defaults = path.join(root, 'resources', 'config');
    const user = path.join(root, 'config');
    return { root, defaults, user };
}

/** 往目录里写文件，自动建父级 */
async function write(dir, name, content) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
}

/** 用两个隔离目录加载配置（合并逻辑与 `Config` 无关） */
function loadFrom(defaults, user, env = {}) {
    return readLayers(
        [
            { dir: defaults, slot: 'defaults' },
            { dir: user, slot: 'user' },
        ],
        { env }
    );
}

/** 与 `Config.load()` 相同的降级方案，但目录由调用方给 */
function loadWithFallback(defaults, user, env = {}) {
    return loadConfig(
        [
            [
                { dir: defaults, slot: 'defaults' },
                { dir: user, slot: 'user' },
            ],
            [{ dir: defaults, slot: 'defaults' }],
        ],
        { env }
    );
}

test('环境变量替换支持默认值', () => {
    const env = { TOKEN: 'abc' };
    assert.equal(substituteEnv('${TOKEN}', env), 'abc');
    assert.equal(substituteEnv('${MISSING:-fallback}', env), 'fallback');
    assert.throws(() => substituteEnv('${MISSING}', env), ConfigError);
});

test('递归替换数组与嵌套对象', () => {
    const input = { a: '${X}', list: ['${X}', 1], nested: { b: '${X:-d}' } };
    assert.deepEqual(substituteEnv(input, { X: 'v' }), { a: 'v', list: ['v', 1], nested: { b: 'v' } });
});

test('深度合并：对象递归、数组覆盖', () => {
    const merged = deepMerge({ a: { b: 1, c: 2 }, list: [1, 2] }, { a: { c: 3 }, list: [9] });
    assert.deepEqual(merged, { a: { b: 1, c: 3 }, list: [9] });
});

test('深度合并：上层的 null 视为没写，不抹掉默认层', () => {
    assert.deepEqual(deepMerge({ a: { b: 1 } }, { a: null }), { a: { b: 1 } });
    assert.deepEqual(deepMerge({ a: { b: 1 } }, { a: { b: null } }), { a: { b: 1 } });
});

test('plugin.yaml：默认层停用的插件不会被用户层的空 plugins 抹掉，显式写 enabled: true 可重新启用', async () => {
    const { defaults, user } = await fakeProject('cfg-plugin-null-');
    await write(defaults, 'plugin.yaml', 'plugins:\n  example:\n    enabled: false\n');
    // 旧版模板拷过去的用户层只有 `plugins:` 一行加注释
    await write(user, 'plugin.yaml', 'plugins:\n  # untrusted:\n  #     enabled: false\n');

    const config = await loadFrom(defaults, user);
    assert.deepEqual(config.plugin.plugins, { example: { enabled: false } });

    await write(user, 'plugin.yaml', 'plugins:\n  example:\n    enabled: true\n');
    const enabled = await loadFrom(defaults, user);
    assert.deepEqual(enabled.plugin.plugins, { example: { enabled: true } });
});

test('平台名格式校验', () => {
    assert.equal(isValidPlatform('qq'), true);
    assert.equal(isValidPlatform('zulip.my-instance'), true);
    assert.equal(isValidPlatform('QQ'), false);
    assert.equal(isValidPlatform('1qq'), false);
});

test('配置校验能一次列出多个错误', () => {
    const errors = collectErrors({
        adapters: { mock: { type: 'mock' } },
        kernel: { log_keep_days: 0 },
        accounts: [
            { type: 'mock', accounts: [{ platform: 'QQ', user_id: '' }, { platform: 'qq' }] },
            { name: 'a', type: 'mock', accounts: [{ platform: 'mock', user_id: '1' }] },
            { name: 'a', type: 'mock', accounts: [] },
            { type: 'nope', accounts: [] },
            { name: 'mock2', type: 'mock', message_max_chars: 0, accounts: [] },
        ],
    });

    assert.ok(
        errors.some((error) => error.includes('不应包含 type 字段')),
        '默认配置不允许写实例字段'
    );
    assert.ok(
        errors.some((error) => error.includes('platform')),
        'platform 必填且要合法'
    );
    assert.ok(
        errors.some((error) => error.includes('user_id')),
        'user_id 必填'
    );
    assert.ok(
        errors.some((error) => error.includes('name 重复')),
        '实例名唯一'
    );
    assert.ok(
        errors.some((error) => error.includes('缺少默认配置')),
        '类型必须有默认配置'
    );
    assert.ok(
        errors.some((error) => error.includes('log_keep_days')),
        '日志保留天数必须是正整数'
    );
    assert.ok(
        errors.some((error) => error.includes('message_max_chars')),
        '适配器消息上限必须是正整数'
    );
});

test('kernel.log_level 只接受已知级别', () => {
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'off']) {
        assert.deepEqual(collectErrors({ kernel: { log_level: level } }), [], `应接受 ${level}`);
    }
    for (const level of ['warning', 'LOG', 'verbose', 3]) {
        assert.ok(
            collectErrors({ kernel: { log_level: level } }).some((error) => error.includes('log_level')),
            `应拒绝 ${String(level)}`
        );
    }
});

test('适配器未声明 message_max_chars 时报错', () => {
    const errors = collectErrors({
        adapters: { mock: { console: false } },
        accounts: [{ type: 'mock', accounts: [{ platform: 'mock', user_id: '1' }] }],
    });
    assert.ok(
        errors.some((error) => error.includes('message_max_chars')),
        '框架不再兜底，必须由适配器 yaml 提供'
    );
});

test('kernel 的去重/并发/超时配置必须有意义', () => {
    const has = (cfg, field) => collectErrors(cfg).some((error) => error.includes(field));

    // 去重：0 会让窗口为空或记不住条目，等于关掉去重
    assert.ok(has({ kernel: { dedupe: { ttl: 0 } } }, 'dedupe.ttl'), 'ttl=0 无效');
    assert.ok(has({ kernel: { dedupe: { ttl: -1 } } }, 'dedupe.ttl'), '负 ttl 无效');
    assert.ok(has({ kernel: { dedupe: { max: 0 } } }, 'dedupe.max'), 'max=0 会静默失效');
    assert.ok(has({ kernel: { dedupe: { max: 1.5 } } }, 'dedupe.max'), 'max 必须是整数');

    // 超时：0 或负数会被当成不限制
    assert.ok(has({ kernel: { handler_timeout: 0 } }, 'handler_timeout'));
    assert.ok(has({ kernel: { action_timeout: -5 } }, 'action_timeout'));

    // 并发：0 合法（不限制），负数与非整数不合法
    assert.ok(has({ kernel: { concurrency: { event: -1 } } }, 'concurrency.event'));
    assert.ok(has({ kernel: { concurrency: { event: 1.5 } } }, 'concurrency.event'));
    assert.deepEqual(collectErrors({ kernel: { concurrency: { event: 0, action: 0 } } }), [], '0 表示不限制');

    // 正常值不应报错
    assert.deepEqual(
        collectErrors({
            kernel: { dedupe: { ttl: 300, max: 10_000 }, handler_timeout: 120_000, concurrency: { event: 64 } },
        }),
        []
    );
});

test('Config 实例暴露 plugin 分节，App 才能拿到停用开关', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Config.prototype, 'plugin');
    assert.equal(typeof descriptor?.get, 'function', '少了 getter，plugin.yaml 的开关会静默失效');
});

test('配置校验通过后 normalize 出默认值，并把实例展开成账号', () => {
    const config = normalize({
        adapters: { mock: { console: false } },
        accounts: [{ type: 'mock', accounts: [{ platform: 'mock', user_id: '1' }] }],
    });
    assert.equal(config.kernel.logLevel, 'info');
    assert.equal(config.kernel.logKeepDays, 7, '日志默认保留一周');
    assert.equal(config.kernel.actionTimeout, 30000);
    assert.equal(config.paths, undefined, '路径不进配置对象');
    assert.equal(config.admin, undefined, '管理面板已移除');
    assert.equal(config.market, undefined, '插件市场已移除');
    assert.deepEqual(config.plugin.dirs, [PLUGINS_DIR], '插件目录固定，不可配置');
    assert.deepEqual(config.plugin.plugins, {}, '默认不单独停用任何插件');

    assert.equal(config.instances.mock.type, 'mock', '实例配置带上类型');
    assert.equal(config.instances.mock.console, false, '实例继承类型默认值');
    assert.deepEqual(
        config.accounts.map((account) => account.id),
        ['mock-1'],
        '账号 ID 按 平台-身份 生成'
    );
    assert.equal(config.accounts[0].adapterId, 'mock', 'adapterId 指向实例名');
});

test('省略 accounts 表示自动发现该实例的全部账号', () => {
    const errors = collectErrors({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [
            { type: 'mock', accounts: [] },
            { type: 'mock', name: 'b' },
        ],
    });
    assert.deepEqual(errors, [], '省略或为空都不算配置错误');

    const config = normalize({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [{ type: 'mock' }],
    });
    assert.deepEqual(config.accounts, [], '没有声明账号时账号表为空，等适配器发现');
    assert.equal(config.instances.mock.name, 'mock', '实例本身仍然创建');
});

test('实例级 owner 作为账号默认主人，账号写了则覆盖', () => {
    const config = normalize({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [
            {
                type: 'mock',
                owner: ['10001'],
                accounts: [
                    { platform: 'mock', user_id: '1' },
                    { platform: 'mock', user_id: '2', owner: ['20002'] },
                    { platform: 'mock', user_id: '3', owner: [] },
                ],
            },
        ],
    });

    assert.deepEqual(config.accounts[0].owner, ['10001'], '没写 owner 时继承实例级');
    assert.deepEqual(config.accounts[1].owner, ['20002'], '账号自己的 owner 优先');
    assert.deepEqual(config.accounts[2].owner, [], '显式写空数组表示这个号没有主人');
    assert.deepEqual(config.instances.mock.owner, ['10001'], '实例配置本身也保留 owner');
});

test('实例级 owner 写法非法时被拒绝', () => {
    const errors = collectErrors({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [{ type: 'mock', owner: '10001', accounts: [{ platform: 'mock', user_id: '1' }] }],
    });
    assert.ok(errors.some((error) => error.includes('accounts[0].owner 必须是数组')));
});

test('实例级 limits/features 被声明式账号继承，账号级逐字段覆盖', () => {
    const config = normalize({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [
            {
                type: 'mock',
                limits: { qps: 5 },
                features: { 'message.delete': true },
                accounts: [
                    { platform: 'mock', user_id: '1' },
                    { platform: 'mock', user_id: '2', limits: { min_interval: 1000 } },
                    { platform: 'mock', user_id: '3', limits: { qps: 1 }, features: { 'message.delete': false } },
                ],
            },
        ],
    });

    assert.deepEqual(config.accounts[0].limits, { qps: 5 }, '没写时继承实例级');
    assert.deepEqual(config.accounts[0].features, { 'message.delete': true });
    assert.deepEqual(config.accounts[1].limits, { qps: 5, min_interval: 1000 }, '账号补充的字段与实例级合并');
    assert.deepEqual(config.accounts[2].limits, { qps: 1 }, '同名字段由账号覆盖');
    assert.deepEqual(config.accounts[2].features, { 'message.delete': false });
});

test('limits 只接受非负数字，写错不会被静默当成 0', () => {
    const base = (limits) => ({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [{ type: 'mock', limits, accounts: [{ platform: 'mock', user_id: '1' }] }],
    });

    assert.deepEqual(collectErrors(base({ qps: 3, min_interval: 1000 })), [], '合法值通过');
    assert.deepEqual(collectErrors(base({ qps: 0, min_interval: 0 })), [], '0 表示关闭该项，合法');
    for (const bad of [{ min_interval: '2s' }, { qps: '5' }, { qps: -1 }, { minInterval: null }]) {
        assert.ok(
            collectErrors(base(bad)).some((error) => error.includes('limits')),
            `${JSON.stringify(bad)} 应被拒绝`
        );
    }
    assert.ok(collectErrors(base(5)).some((error) => error.includes('limits 必须是对象')));
    assert.ok(
        collectErrors(base({ min_intervals: 100 })).some((error) => error.includes('不是有效字段')),
        '字段名拼错必须报错，否则会静默不限流'
    );

    // 账号级同样校验
    const accountLevel = collectErrors({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [{ type: 'mock', accounts: [{ platform: 'mock', user_id: '1', limits: { qps: -3 } }] }],
    });
    assert.ok(accountLevel.some((error) => error.includes('limits.qps 必须是非负数字')));
});

test('features 必须是布尔映射', () => {
    const base = (features) => ({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [{ type: 'mock', features, accounts: [{ platform: 'mock', user_id: '1' }] }],
    });

    assert.deepEqual(collectErrors(base({ 'message.delete': true })), []);
    assert.ok(collectErrors(base('message.delete')).some((error) => error.includes('features 必须是对象')));
    assert.ok(
        collectErrors(base({ 'message.delete': 'yes' })).some((error) => error.includes('必须是布尔值')),
        '值不是布尔要报错'
    );
});

test('账号 self 重复会被拒绝', () => {
    const errors = collectErrors({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [
            { type: 'mock', accounts: [{ platform: 'qq', user_id: '1' }] },
            { name: 'other', type: 'mock', accounts: [{ platform: 'qq', user_id: '1' }] },
        ],
    });
    assert.ok(errors.some((error) => error.includes('self 重复')));
});

// ── 模块化加载 ──────────────────────────────────────────────

test('每个模块一个文件，用户层按模块覆盖，对象深合并', async () => {
    const { defaults, user } = await fakeProject('cfg-basic-');

    await write(
        defaults,
        'kernel.yaml',
        ['log_level: info', 'action_timeout: 30000', 'dedupe:', '    ttl: 300', '    max: 10000', ''].join('\n')
    );
    // 用户只改一个字段
    await write(user, 'kernel.yaml', 'log_level: debug\n');

    await write(
        defaults,
        'accounts.yaml',
        ['- type: mock', '  accounts:', '      - platform: mock', "        user_id: '1'", ''].join('\n')
    );
    await write(defaults, 'adapters/mock.yaml', 'console: false\nmessage_max_chars: 4000\n');

    const config = await loadFrom(defaults, user);

    assert.equal(config.kernel.logLevel, 'debug', '用户层覆盖');
    assert.equal(config.kernel.actionTimeout, 30000, '未覆盖的字段保留默认值');
    assert.equal(config.kernel.dedupe.ttl, 300, '嵌套对象深合并');
    assert.equal(config.accounts.length, 1);

    assert.equal(config.sources.modules.kernel.user, path.join(user, 'kernel.yaml'));
    assert.equal(config.sources.modules.accounts.user, null);
    assert.deepEqual(config.sources.userFiles, [path.join(user, 'kernel.yaml')]);
});

test('列表模块整体替换，不做逐项合并', async () => {
    const { defaults, user } = await fakeProject('cfg-arr-');

    await write(
        defaults,
        'accounts.yaml',
        [
            '- type: mock',
            '  accounts:',
            '      - platform: mock',
            "        user_id: '1'",
            '- name: b',
            '  type: mock',
            '  accounts:',
            '      - platform: mock',
            "        user_id: '2'",
            '',
        ].join('\n')
    );
    await write(
        user,
        'accounts.yaml',
        ['- type: mock', '  accounts:', '      - platform: mock', "        user_id: '3'", ''].join('\n')
    );
    await write(defaults, 'adapters/mock.yaml', 'console: false\nmessage_max_chars: 4000\n');

    const config = await loadFrom(defaults, user);
    assert.deepEqual(
        config.accounts.map((item) => item.id),
        ['mock-3'],
        '实例清单由用户层整份接管，注释即停用'
    );
});

test('适配器默认值按类型名合并，实例继承后可逐字段覆盖', async () => {
    const { defaults, user } = await fakeProject('cfg-frag-');

    await write(defaults, 'adapters/mock.yaml', 'console: true\nextra: keep\nmessage_max_chars: 4000\n');
    await write(user, 'adapters/mock.yaml', 'console: false\n');
    await write(
        user,
        'accounts.yaml',
        ['- type: mock', '  demo: true', '  accounts:', '      - platform: mock', "        user_id: '1'", ''].join('\n')
    );

    const config = await loadFrom(defaults, user);

    assert.deepEqual(config.instances.mock, {
        console: false, // 用户层覆盖的类型默认值
        extra: 'keep', // 未被覆盖的默认值保留
        demo: true, // 实例自己写的字段
        type: 'mock',
        name: 'mock',
        platform: 'mock', // 单账号实例从账号推导
        message_max_chars: 4000, // 由适配器默认值提供，框架不兜底
    });
});

test('用户层适配器文件是旧副本（缺新默认字段）时，不丢弃整份配置', async () => {
    const { defaults, user } = await fakeProject('cfg-stale-');

    // 默认层随代码升级，新增了 message_max_chars
    await write(defaults, 'adapters/mock.yaml', 'console: true\nmessage_max_chars: 4000\n');
    // 用户层是很早以前复制的快照，没有这个字段
    await write(user, 'adapters/mock.yaml', 'console: false\n');
    await write(
        user,
        'accounts.yaml',
        ['- type: mock', '  accounts:', '      - platform: mock', "        user_id: '1'", ''].join('\n')
    );

    const { value, warnings } = await loadWithFallback(defaults, user);

    assert.deepEqual(warnings, [], '不能因为用户层缺字段就降级');
    assert.equal(value.instances.mock.message_max_chars, 4000, '默认层补齐缺失字段');
    assert.equal(value.instances.mock.console, false, '用户层仍然覆盖');
    assert.equal(value.accounts.length, 1, '实例与账号都要保留');
});

test('Config 的读盘方案必须让默认层打底（只读用户层会漏掉新增默认字段）', async () => {
    // 这里断言的是「层组合」本身：漏一层不会报错，只会静默丢配置。
    const [normal, fallback] = CONFIG_PLANS;
    assert.deepEqual(
        normal.map((layer) => layer.slot),
        ['defaults', 'user'],
        '正常路径：默认层打底 + 用户层覆盖'
    );
    assert.deepEqual(
        fallback.map((layer) => layer.slot),
        ['defaults'],
        '用户层写坏时只用默认层'
    );
});

test('同一类型可开多个实例，用 name 区分', async () => {
    const { defaults, user } = await fakeProject('cfg-multi-');

    await write(defaults, 'adapters/mock.yaml', 'console: false\nmessage_max_chars: 4000\n');
    await write(
        user,
        'accounts.yaml',
        [
            '- name: one',
            '  type: mock',
            '  accounts:',
            '      - platform: mock',
            "        user_id: '1'",
            '- name: two',
            '  type: mock',
            '  accounts:',
            '      - platform: mock',
            "        user_id: '2'",
            '',
        ].join('\n')
    );

    const config = await loadFrom(defaults, user);

    assert.deepEqual(Object.keys(config.instances).sort(), ['one', 'two']);
    assert.deepEqual(
        config.accounts.map((item) => item.adapterId),
        ['one', 'two'],
        '账号各挂到自己的实例上'
    );
});

test('plugin.yaml 只支持 enabled，其余字段报错', async () => {
    const { defaults, user } = await fakeProject('cfg-plugin-');

    await write(user, 'plugin.yaml', 'plugins:\n  example:\n    deny: [message.send.private]\n');

    await assert.rejects(() => loadFrom(defaults, user), /deny 不是有效字段/);
});

test('媒体缓存配置取自 kernel.yaml 的 cache 段', async () => {
    const { defaults, user } = await fakeProject('cfg-cache-');

    await write(defaults, 'adapters/mock.yaml', 'console: false\n');
    await write(defaults, 'kernel.yaml', 'cache:\n  max_mb: 256\n');
    await write(user, 'kernel.yaml', 'cache:\n  max_mb: 128\n  max_file_mb: 8\n');

    const config = await loadFrom(defaults, user);
    assert.deepEqual(Object.keys(config.adapters), ['mock']);
    assert.deepEqual(
        config.kernel.cache,
        { enabled: true, maxMb: 128, maxFileMb: 8, timeout: 15_000 },
        '用户层覆盖默认层，未写的字段沿用默认值'
    );
});

test('默认配置里写实例字段会被拒绝，并回退到默认配置', async () => {
    const { defaults, user } = await fakeProject('cfg-bad-');
    await write(defaults, 'adapters/mock.yaml', 'console: false\n');
    await write(user, 'adapters/mock.yaml', 'type: mock\n');

    const instance = await loadWithFallback(defaults, user);
    assert.ok(
        instance.warnings.some((line) => line.includes('不应包含 type 字段')),
        `应记下降级原因，实际：${instance.warnings.join(' | ')}`
    );
    assert.deepEqual(instance.value.sources.userFiles, [], '出错的用户层文件不生效');

    // plugin.plugins 的键不允许占用 config/ 下的保留目录名
    const second = await fakeProject('cfg-bad2-');
    await write(second.user, 'plugin.yaml', 'plugins:\n  adapters:\n    enabled: false\n');
    const other = await loadWithFallback(second.defaults, second.user);
    assert.ok(other.warnings.some((line) => line.includes('保留名')));
});

test('模块文件根节点类型错误时回退到默认配置', async () => {
    const { defaults, user } = await fakeProject('cfg-kind-');
    await write(defaults, 'kernel.yaml', 'log_level: warn\n');
    await write(user, 'kernel.yaml', '- just\n- a list\n');

    const instance = await loadWithFallback(defaults, user);
    assert.ok(instance.warnings.some((line) => line.includes('根节点必须是对象')));
    assert.equal(instance.value.kernel.logLevel, 'warn', '回退后使用默认层');

    const second = await fakeProject('cfg-kind2-');
    await write(second.user, 'accounts.yaml', 'id: a\n');
    const other = await loadWithFallback(second.defaults, second.user);
    assert.ok(other.warnings.some((line) => line.includes('根节点必须是列表')));
    assert.deepEqual(other.value.accounts, []);
});

test('未识别的模块文件会被记录，便于发现拼写错误', async () => {
    const { defaults, user } = await fakeProject('cfg-unk-');
    await write(user, 'kernal.yaml', 'log_level: debug\n');

    const config = await loadFrom(defaults, user);
    assert.deepEqual(config.sources.unknownModules, ['kernal']);
});

test('插件 ID 不能占用 config/ 下保留名', () => {
    const errors = collectErrors({
        adapters: { mock: { message_max_chars: 4000 } },
        accounts: [],
        plugin: {
            plugins: {
                kernel: { enabled: false },
                adapters: { enabled: false },
                ok: { enabled: true },
            },
        },
    });
    assert.equal(errors.filter((error) => error.includes('保留名')).length, 2);
});

test('真实默认层可被加载，且不需要项目 config 目录', async () => {
    // 默认层用真正的 `resources/config`；用户层用一个空目录，模拟「用户什么都没改」
    const emptyUserDir = await tempDir('cfg-empty-');
    const config = await loadFrom(DEFAULTS_DIR, emptyUserDir, {});

    assert.equal(config.kernel.logLevel, 'info');
    assert.ok(Object.hasOwn(config.instances, 'mock'), '默认启用 mock 实例');
    assert.equal(Object.hasOwn(config.instances, 'onebot11'), false, '默认不连真实平台，OneBot v11 保持注释');
    assert.ok(
        config.accounts.some((account) => account.self.platform === 'mock'),
        '默认账号来自默认实例的 accounts'
    );
});

test('启动时递归补齐缺失配置，且不覆盖已有文件', async () => {
    const root = await tempDir('cfg-copy-');
    const defaults = path.join(root, 'resources', 'config');
    const user = path.join(root, 'config');

    await write(defaults, 'kernel.yaml', 'log_level: info\n');
    await write(defaults, 'adapters/mock.yaml', 'console: false\n');
    await write(user, 'kernel.yaml', 'log_level: debug\n');

    await copyMissingConfigFiles(defaults, user);

    assert.equal(await readFile(path.join(user, 'kernel.yaml'), 'utf8'), 'log_level: debug\n');
    assert.equal(await readFile(path.join(user, 'adapters', 'mock.yaml'), 'utf8'), 'console: false\n');
});
