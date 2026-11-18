/**
 * 测试运行器
 *
 * 先统计待跑文件数，再把总数通过环境变量交给报告器，
 * 以便输出 [3/23] 这样的进度。直接 `node --test` 拿不到总数。
 *
 * 用法：
 *   node test/run.js "test/unit/*.test.js"
 *   node test/run.js --concurrency=1 "test/unit/*.test.js" "test/e2e/*.test.js"
 */
import { globSync } from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const patterns = [];
let concurrency;

for (const arg of args) {
    if (arg.startsWith('--concurrency=')) concurrency = arg.slice('--concurrency='.length);
    else patterns.push(arg);
}
if (!patterns.length) patterns.push('test/unit/*.test.js');

const files = patterns.flatMap((pattern) => globSync(pattern)).sort();

if (!files.length) {
    console.error('未匹配到测试文件');
    process.exit(1);
}

const nodeArgs = ['--test', '--test-reporter=./test/reporter/progress.js'];
if (concurrency) nodeArgs.push(`--test-concurrency=${concurrency}`);

const child = spawn(process.execPath, [...nodeArgs, ...files], {
    stdio: 'inherit',
    env: { ...process.env, TEST_FILE_TOTAL: String(files.length) },
});

const code = await new Promise((resolve) => child.on('exit', resolve));
process.exit(code ?? 1);
