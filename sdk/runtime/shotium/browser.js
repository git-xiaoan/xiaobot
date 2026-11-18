import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CdpConnection } from './cdp.js';
import { ShotiumError } from './errors.js';

/**
 * 浏览器发现与进程生命周期
 *
 * 只用系统已安装的浏览器：不下载 Chromium。找不到浏览器时给出明确指引。
 */

/** 各平台常见安装位置（按优先级） */
const CANDIDATES = {
    win32: [
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Chromium/Application/chrome.exe',
    ],
    darwin: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    linux: [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
        '/snap/bin/chromium',
    ],
};

/**
 * 找浏览器可执行文件
 *
 * `SHOTIUM_BROWSER` 环境变量优先。
 * @param {{ browserPath?: string }} [options]
 * @returns {string} 可执行文件绝对路径
 */
export function findBrowser(options = {}) {
    const explicit = options.browserPath || process.env.SHOTIUM_BROWSER;
    if (explicit) {
        if (!existsSync(explicit)) throw new ShotiumError(`指定的浏览器不存在: ${explicit}`);
        return explicit;
    }

    const list = CANDIDATES[process.platform] ?? CANDIDATES.linux;
    for (const candidate of list) {
        if (existsSync(candidate)) return candidate;
    }

    throw new ShotiumError(
        '没有找到 Chrome / Chromium / Edge，无法渲染图片。\n' +
            '请安装其中之一，或用环境变量 SHOTIUM_BROWSER 指向浏览器可执行文件。'
    );
}

/** 启动参数：无头、无沙箱、禁滚动条、允许加载本地资源 */
function launchArgs(userDataDir) {
    return [
        '--headless=new',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--metrics-recording-only',
        '--mute-audio',
        '--hide-scrollbars',
        // 模板可能引用同目录的 css / 字体，没有这条会被同源策略挡掉
        '--allow-file-access-from-files',
        '--font-render-hinting=none',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
    ];
}

/**
 * 启动浏览器并连上它的调试端口
 *
 * `--remote-debugging-port=0` 由系统分配端口，实际端口写入
 * `<user-data-dir>/DevToolsActivePort` 第一行。
 *
 * 启动器进程退出是正常的：Windows 上 `chrome.exe` 会把真正的浏览器
 * 移交后自行退出。因此进程退出不作为失败依据，只作为诊断信息。
 *
 * @param {{ browserPath?: string, timeout?: number }} [options]
 * @returns {Promise<{ connection: CdpConnection, browserPath: string, close: () => Promise<void> }>}
 */
export async function launchBrowser(options = {}) {
    const browserPath = findBrowser(options);
    const userDataDir = await mkdtemp(path.join(tmpdir(), 'shotium-'));
    const timeout = options.timeout ?? 20_000;

    const child = spawn(browserPath, launchArgs(userDataDir), {
        stdio: 'ignore',
        windowsHide: true,
    });

    /** 启动器退出信息，仅在等待端口超时时用于排错 */
    let exitInfo = null;
    child.on('exit', (code, signal) => {
        exitInfo = `启动器已退出 code=${code} signal=${signal ?? '-'}`;
    });
    child.on('error', (error) => {
        exitInfo = `启动失败: ${error.message}`;
    });

    /** @type {CdpConnection | null} */
    let connection = null;

    const close = async () => {
        // 用 CDP 关闭：启动器进程可能早已退出
        try {
            await connection?.send('Browser.close', {}, { timeout: 3000 });
        } catch {
            // 已断开
        }
        try {
            connection?.close();
        } catch {
            // 忽略
        }
        try {
            child.kill();
        } catch {
            // 已退出
        }
        await rmDirRetry(userDataDir);
    };

    try {
        const port = await waitForPort(userDataDir, timeout, () => exitInfo);
        const socketUrl = await readBrowserSocket(port, timeout, () => exitInfo);
        connection = await new CdpConnection(socketUrl).connect();
        return { connection, browserPath, close };
    } catch (error) {
        await close();
        throw error;
    }
}

/** 轮询 DevToolsActivePort，拿到实际调试端口 */
async function waitForPort(userDataDir, timeout, exitInfoOf) {
    const file = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
        try {
            const text = await readFile(file, 'utf8');
            const port = Number(text.split('\n')[0]);
            if (Number.isInteger(port) && port > 0) return port;
        } catch {
            // 文件还没写出来
        }
        await sleep(50);
    }
    const info = exitInfoOf();
    throw new ShotiumError(`等待浏览器调试端口超时（${timeout}ms${info ? `；${info}` : ''}）`);
}

/** 从 /json/version 取浏览器级 WebSocket 地址 */
async function readBrowserSocket(port, timeout, exitInfoOf) {
    const deadline = Date.now() + timeout;
    let lastError = null;

    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
                signal: AbortSignal.timeout(3000),
            });
            const body = await response.json();
            if (body?.webSocketDebuggerUrl) return body.webSocketDebuggerUrl;
            lastError = new ShotiumError('/json/version 未返回 webSocketDebuggerUrl');
        } catch (error) {
            lastError = error;
        }
        await sleep(100);
    }
    const info = exitInfoOf();
    throw new ShotiumError(`连接浏览器调试端口失败: ${lastError?.message ?? '超时'}${info ? `（${info}）` : ''}`);
}

/**
 * 删临时目录：Windows 上浏览器退出后文件可能仍被占用，重试几次
 * @param {string} dir
 */
async function rmDirRetry(dir) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            await rm(dir, { recursive: true, force: true });
            return;
        } catch {
            await sleep(100 * (attempt + 1));
        }
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
