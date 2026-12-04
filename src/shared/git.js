import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { samePath } from './util.js';

/** git 命令超时（毫秒）：网络异常时不至于挂死 */
const GIT_TIMEOUT_MS = 120_000;

/** stderr 片段 → 人能看懂的原因 */
const FAILURE_HINTS = [
    [/Permission denied|publickey|Authentication failed/i, '没有仓库访问权限（检查 SSH key 或凭据）'],
    [/Could not resolve host|Network is unreachable|Connection (timed out|refused)/i, '网络不可达（检查网络或代理）'],
    [/not possible to fast[- ]forward|diverged|have diverged/i, '本地与远端已分叉，需人工合并（不会自动 merge）'],
    [/local changes|would be overwritten|Please commit your changes/i, '本地改动与远端冲突'],
    [/not a git repository/i, '不是 git 仓库'],
    [/no upstream|no tracking information/i, '当前分支没有配置上游分支'],
];

/**
 * 执行 git 命令
 *
 * 失败不抛异常：调用方统一看 `ok`，便于把原因写进日志与回复。
 * @param {string} dir
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, timedOut: boolean }>}
 */
function run(dir, args, timeoutMs = GIT_TIMEOUT_MS) {
    return new Promise((resolve) => {
        execFile(
            'git',
            args,
            { cwd: dir, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
            (error, stdout, stderr) => {
                resolve({
                    ok: !error,
                    stdout: String(stdout ?? '').trim(),
                    stderr: String(stderr ?? '').trim(),
                    timedOut: error?.killed === true || error?.code === 'ETIMEDOUT',
                });
            }
        );
    });
}

/** 目录自身是否为仓库根（`plugins/example` 这类属于上层仓库的子目录不算） */
export async function isRepo(dir) {
    if (!existsSync(dir)) return false;
    const top = await run(dir, ['rev-parse', '--show-toplevel']);
    if (!top.ok) return false;
    // git 返回正斜杠、大小写也可能与传入不同，必须归一后比较
    return samePath(top.stdout, dir);
}

/**
 * 仓库状态
 *
 * `dirty` 只看**已跟踪文件**的改动：运行时产物（`data/`、`temp/`）本来就被
 * `.gitignore` 排除，未配置忽略的部署里也不该因为日志文件而拒绝更新。
 * 未跟踪文件唯一的风险是与远端新增文件同名，那种情况 `pull` 会自己报错。
 *
 * `failed` 表示命令本身没跑成（不是「工作区脏」）：两者要分开，
 * 否则 git 出错时会给用户一个完全误导的「有未提交改动」。
 *
 * @param {string} dir
 * @returns {Promise<{ branch: string, upstream: string, clean: boolean, dirty: string, failed: boolean }>}
 */
export async function status(dir) {
    const [branch, upstream, porcelain] = await Promise.all([
        run(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
        run(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
        run(dir, ['status', '--porcelain', '--untracked-files=no']),
    ]);
    return {
        branch: branch.ok ? branch.stdout : '',
        upstream: upstream.ok ? upstream.stdout : '',
        clean: porcelain.ok && porcelain.stdout === '',
        dirty: porcelain.ok ? porcelain.stdout : '',
        failed: !porcelain.ok,
    };
}

/**
 * 备份工作区改动到 stash
 *
 * `/update force` 拉取前调用：改动不丢，落在 stash 里可随时 `git stash list` 找回。
 * 没有改动时 git 不会创建 stash 条目，返回 `created: false`。
 *
 * @param {string} dir 仓库根目录
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, created?: boolean }>}
 */
export async function stash(dir) {
    const result = await run(dir, ['stash', 'push', '--include-untracked', '-m', 'xiaobot: /update force 前自动备份']);
    if (!result.ok) {
        return { ok: false, reason: describe(result.stderr, '备份工作区改动失败'), detail: firstLine(result.stderr) };
    }
    // 无改动时输出 "No local changes to save"
    return { ok: true, created: !/No local changes to save/i.test(result.stdout) };
}

/**
 * 拉取前置检查：目录存在、是仓库根、有上游、工作区干净
 * @param {string} dir
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, info?: any }>}
 */
async function precheck(dir) {
    if (!existsSync(dir)) return { ok: false, reason: `目录不存在: ${dir}` };
    if (!(await isRepo(dir))) {
        return { ok: false, reason: '不是独立的 git 仓库（属于上层仓库，请随上层一起更新）' };
    }

    const info = await status(dir);
    if (info.failed) return { ok: false, reason: '无法读取仓库状态（git status 执行失败）', info };
    if (!info.upstream) {
        return { ok: false, reason: `分支 ${info.branch || '(未知)'} 没有配置上游分支，无法拉取`, info };
    }
    if (!info.clean) {
        return {
            ok: false,
            reason: '工作区有未提交改动，已跳过更新',
            detail: info.dirty.split('\n').slice(0, 5).join('; '),
            info,
        };
    }
    return { ok: true, info };
}

/**
 * 探测远端是否领先（只 fetch，不改工作区）
 *
 * 与 `pull` 的前置检查不同：**不要求工作区干净**。`/update force` 要先问
 * 「值不值得 stash 掉用户改动」，这一步必须在 stash 之前做。
 *
 * @param {string} dir 仓库根目录
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, branch?: string,
 *   commits?: number, head?: string, changed?: boolean }>}
 */
export async function behind(dir, options = {}) {
    if (!existsSync(dir)) return { ok: false, reason: `目录不存在: ${dir}` };
    if (!(await isRepo(dir))) {
        return { ok: false, reason: '不是独立的 git 仓库（属于上层仓库，请随上层一起更新）' };
    }

    const info = await status(dir);
    if (info.failed) return { ok: false, reason: '无法读取仓库状态（git status 执行失败）' };
    if (!info.upstream) {
        return { ok: false, reason: `分支 ${info.branch || '(未知)'} 没有配置上游分支，无法拉取` };
    }

    const fetched = await run(dir, ['fetch', '--prune'], options.timeoutMs ?? GIT_TIMEOUT_MS);
    if (!fetched.ok) {
        const reason = fetched.timedOut
            ? `探测超时（${Math.round((options.timeoutMs ?? GIT_TIMEOUT_MS) / 1000)} 秒）`
            : describe(fetched.stderr, '拉取失败');
        return { ok: false, reason, detail: firstLine(fetched.stderr) };
    }

    const head = await run(dir, ['rev-parse', 'HEAD']);
    const count = await run(dir, ['rev-list', '--count', `HEAD..${info.upstream}`]);
    const commits = count.ok ? Number(count.stdout) || 0 : 0;

    return {
        ok: true,
        branch: info.branch,
        head: head.ok ? head.stdout : '',
        commits,
        changed: commits > 0,
    };
}

/**
 * 从远端拉取更新
 *
 * 只走 `--ff-only`：本地有分叉提交时明确失败，绝不自动产生 merge commit。
 * 工作区有未提交改动时直接拒绝，不碰用户改动。
 *
 * @param {string} dir 仓库根目录
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, branch?: string,
 *   commits?: number, before?: string, after?: string, beforeSha?: string, afterSha?: string,
 *   changed?: boolean }>}
 */
export async function pull(dir, options = {}) {
    const pre = await precheck(dir);
    if (!pre.ok) return { ok: false, reason: pre.reason, detail: pre.detail };
    const info = pre.info;

    const before = await run(dir, ['rev-parse', 'HEAD']);
    const result = await run(dir, ['pull', '--ff-only'], options.timeoutMs ?? GIT_TIMEOUT_MS);
    if (!result.ok) {
        const reason = result.timedOut
            ? `拉取超时（${Math.round((options.timeoutMs ?? GIT_TIMEOUT_MS) / 1000)} 秒）`
            : describe(result.stderr, '拉取失败');
        return { ok: false, reason, detail: firstLine(result.stderr) };
    }

    const after = await run(dir, ['rev-parse', 'HEAD']);
    const changed = before.ok && after.ok && before.stdout !== after.stdout;
    const count = changed ? await run(dir, ['rev-list', '--count', `${before.stdout}..${after.stdout}`]) : null;

    return {
        ok: true,
        branch: info.branch,
        // 短 SHA 只用于日志与展示
        before: before.stdout.slice(0, 7),
        after: after.stdout.slice(0, 7),
        // 完整 SHA 给回滚用：短 SHA 在超大仓库可能歧义
        beforeSha: before.stdout,
        afterSha: after.stdout,
        changed,
        commits: count?.ok ? Number(count.stdout) || 0 : 0,
    };
}

/**
 * stderr → 可读原因；认不出来就用调用方给的兜底文案
 * @param {string} stderr
 * @param {string} fallback 例如「拉取失败」
 */
function describe(stderr, fallback) {
    const text = stderr || '';
    for (const [pattern, hint] of FAILURE_HINTS) {
        if (pattern.test(text)) return hint;
    }
    // git 的 index.lock 冲突：两个助手并发拉取时会撞上
    if (/index\.lock|Unable to create|another git process/i.test(text)) return '另一个 git 进程正在操作该仓库';
    return fallback;
}

/** 日志用的一行细节 */
function firstLine(text) {
    const line = String(text ?? '')
        .split('\n')
        .map((item) => item.trim())
        .find((item) => item && !item.startsWith('hint:'));
    return line ?? '';
}
