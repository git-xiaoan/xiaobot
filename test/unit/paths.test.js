import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    ROOT,
    DEFAULTS_DIR,
    CONFIG_DIR,
    DATA_DIR,
    LOGS_DIR,
    TEMP_DIR,
    CACHE_DIR,
    PLUGINS_DIR,
    PACKAGE_FILE,
} from '../../src/shared/paths.js';
import { Config } from '../../src/core/config/config.js';
import { normalize } from '../../src/core/config/schema.js';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

test('全部路径由项目根派生，与 cwd 无关', () => {
    assert.equal(ROOT, PROJECT_ROOT);

    assert.equal(DEFAULTS_DIR, path.join(ROOT, 'resources', 'config'));
    assert.equal(CONFIG_DIR, path.join(ROOT, 'config'));
    assert.equal(DATA_DIR, path.join(ROOT, 'data'));
    assert.equal(LOGS_DIR, path.join(ROOT, 'data', 'logs'));
    assert.equal(TEMP_DIR, path.join(ROOT, 'temp'));
    assert.equal(CACHE_DIR, path.join(ROOT, 'temp', 'cache'), '媒体缓存在 temp 下，可随 temp 一起清空');
    assert.equal(PLUGINS_DIR, path.join(ROOT, 'plugins'));
    assert.equal(PACKAGE_FILE, path.join(ROOT, 'package.json'));
});

test('日志与数据同处一个目录，便于整体备份', () => {
    assert.equal(path.dirname(LOGS_DIR), DATA_DIR, '日志在数据目录下，排障时拷走 data/ 即可');
    assert.ok(!LOGS_DIR.startsWith(TEMP_DIR), '日志不能放在可随时清空的 temp 下');
});

test('配置对象里不含任何路径', () => {
    const config = normalize({ kernel: { log_level: 'warn' } });

    assert.equal(config.paths, undefined, '路径不进配置对象，需要时直接 import 常量');
    assert.equal(config.root, undefined);
    assert.equal(config.kernel.logLevel, 'warn', '配置项照常归一');
});

test('kernel 只保留真正的配置项', () => {
    const config = normalize({
        kernel: {
            log_level: 'debug',
            action_timeout: 5000,
            concurrency: { event: 8, action: 4 },
            dedupe: { ttl: 60, max: 100 },
        },
    });

    assert.deepEqual(config.kernel, {
        logLevel: 'debug',
        logKeepDays: 7,
        actionTimeout: 5000,
        handlerTimeout: 120_000,
        concurrency: { event: 8, action: 4 },
        dedupe: { ttl: 60, max: 100 },
        cache: { enabled: true, maxMb: 512, maxFileMb: 64, timeout: 15_000 },
    });
});

test('配置里写路径字段不生效', () => {
    // 目录是目录布局的一部分，不接受配置覆盖
    const config = normalize({
        kernel: { data_dir: '/var/lib/evil', temp_dir: '/tmp/evil', log_dir: './mylogs' },
    });

    assert.deepEqual(config.kernel, {
        logLevel: 'info',
        logKeepDays: 7,
        actionTimeout: 30_000,
        handlerTimeout: 120_000,
        concurrency: { event: 64, action: 32 },
        dedupe: { ttl: 300, max: 10_000 },
        cache: { enabled: true, maxMb: 512, maxFileMb: 64, timeout: 15_000 },
    });
    assert.equal(DATA_DIR, path.join(ROOT, 'data'), '实际数据目录仍是常量');
});

test('插件目录固定为 PLUGINS_DIR', () => {
    const config = normalize({ plugin: { dirs: ['./elsewhere'], plugins: {} } });

    assert.deepEqual(config.plugin.dirs, [PLUGINS_DIR], '插件目录不可配置');
});

test('Config 不接受路径注入：目录只来自常量', () => {
    // 传与不传都不该影响读盘位置 —— 构造函数根本不看路径参数
    const config = new Config({ root: '/tmp/proj', configDir: '/tmp/cfg', env: {} });
    assert.ok(config instanceof Config);
    assert.equal(config.loaded, false);
});
