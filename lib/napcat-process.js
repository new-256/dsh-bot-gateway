/**
 * @file lib/napcat-process.js
 * @description NapCat 一键安装与托管进程管理器。
 *
 * 三种运行模式（settings.json → napcat.mode）：
 *
 *  - "wsl"（默认，推荐）：通过 Windows 内置 WSL2 直接运行官方 mlikiowa/napcat-docker 镜像，
 *    插件全程托管 —— 安装 = 把镜像 rootfs 导入为 WSL 发行版（本机有 Docker 时直接 export 复用，
 *    零下载；没有 Docker 时经 Alpine 构建器从 Docker Hub 直拉镜像层并合并）。
 *    启动 = 常驻 wsl.exe 托管进程跑 /app/entrypoint.sh；停止 = wsl --terminate。
 *    优点：无需安装任何第三方软件（WSL2 为 Windows 内置组件）、与官方 Linux 部署完全一致、
 *    端口经 WSL2 localhost 转发对适配器透明。
 *
 *  - "docker"：使用官方镜像 + 本机 Docker Desktop。安装 = docker pull；
 *    启动/停止 = docker start/stop；崩溃重启 = --restart unless-stopped。
 *    前置：本机已安装 Docker Desktop（插件会尝试自动拉起）。
 *
 *  - "windows"（实验性）：下载 NapCat.Shell.Windows.Node.zip（自带 node.exe + QQNT 核心，无头）。
 *    注意：上游 v4.18.19 该包缺少 wrapper.node 依赖的 crypto.dll/ssl.dll（QQ 官方安装包内文件），
 *    在未放置这两个 DLL 的机器上无法启动 —— 优先使用 wsl 模式。
 *
 * 三种模式对外暴露完全一致的 OneBot v11 WS 端口与 WebUI 端口，适配器无需感知差异。
 */

import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, unlink, stat, rename } from 'node:fs/promises';
import { existsSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createLogger, fetchJson, resolveBotGatewayPath } from './util.js';
import { NapCatClient } from './napcat.js';

/** Docker 常量 */
const DOCKER_IMAGE = 'mlikiowa/napcat-docker:latest';
const CONTAINER_NAME = 'napcat-dsh';
const DOCKER_DESKTOP_EXE = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
/** 容器内部固定端口（通过 -p 映射到宿主机配置端口） */
const CONTAINER_WS_PORT = 3001;
const CONTAINER_WEBUI_PORT = 6099;

/** WSL 常量 */
const WSL_DISTRO = 'napcat-dsh';
const WSL_BUILDER_DISTRO = 'napcat-dsh-builder';
const ALPINE_MINIROOTFS_URL = 'https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-3.20.3-x86_64.tar.gz';
/**
 * NapCat 会话控制台日志（发行版内路径）与轮转上限。
 * 入口进程的 stdout/stderr 必须落到文件，不能留在 conhost 控制台里 —— 见 buildWslEntryCommand()。
 */
const WSL_CONSOLE_LOG = '/var/log/napcat/console.log';
const WSL_CONSOLE_LOG_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 运行 docker 命令并收集 stdout
 */
function dockerExec(args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const proc = spawn('docker', args, { windowsHide: true });
    let out = '';
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { proc.kill(); } catch {}
      }, timeoutMs);
    }
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { out += d.toString(); });
    proc.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out });
    });
    proc.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, out: String(err) });
    });
  });
}

/**
 * 探测 docker 引擎是否就绪
 */
async function isDockerEngineReady() {
  const r = await dockerExec(['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 8000 });
  return r.code === 0 && r.out.trim().length > 0;
}

/**
 * 尝试启动 Docker Desktop（幂等），等待引擎就绪
 */
async function ensureDockerEngine({ waitMs = 90000, log } = {}) {
  if (await isDockerEngineReady()) return true;

  if (existsSync(DOCKER_DESKTOP_EXE)) {
    log?.info('Docker 引擎未运行，正在拉起 Docker Desktop...');
    try { spawn(DOCKER_DESKTOP_EXE, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
  } else {
    log?.warn(`未找到 Docker Desktop (${DOCKER_DESKTOP_EXE})，请先安装 Docker`);
    return false;
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    if (await isDockerEngineReady()) {
      log?.info('Docker 引擎已就绪');
      return true;
    }
  }
  log?.warn('等待 Docker 引擎超时');
  return false;
}

/* ══════════════════════ WSL 工具函数 ══════════════════════ */

/**
 * 运行 wsl.exe 命令并收集输出。
 * WSL_UTF8=1 让 wsl.exe 统一输出 UTF-8（默认列表命令输出 UTF-16LE，不便解析）。
 */
function wslExec(args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const proc = spawn('wsl.exe', args, {
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: '1' },
    });
    const chunks = [];
    let err = '';
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
    }
    proc.stdout.on('data', (d) => chunks.push(d));
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out: Buffer.concat(chunks).toString('utf8'), err });
    });
    proc.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, out: '', err: String(e) });
    });
  });
}

/** WSL 是否可用（wsl.exe 存在且能输出版本信息） */
async function isWslAvailable() {
  const r = await wslExec(['--version'], { timeoutMs: 15000 });
  return r.code === 0 && /WSL|Windows|Linux/i.test(r.out);
}

/**
 * 完全无窗口、且独立于父进程地启动 wsl.exe，返回可观测的托管进程句柄。
 *
 * 历史（2026-10-09，已推翻）：当时结论是「直接 spawn wsl.exe 会弹 WindowsTerminal 窗口」，
 * 于是改用 `conhost.exe --headless wsl.exe …` 当宿主。实测证明这条路径有致命副作用：
 * conhost 会成为该会话控制台的唯一出口，把 WSL 入口 pty 的每一条输出格式化进屏幕缓冲区
 * 并滚动，**输出量就是 CPU 量**（控制实验：静默 0.000s/30s；灌流 5.6%~32.4% 单核）。
 * 生产上这一个 conhost 常年吃 0.25 核（19%~37% 单核，全机 16 个 conhost 里 99.9% 的
 * CPU 都来自它），且 detached 后父进程退出仍在烧。
 *
 * 现行方案（2026-10-23 实测）：直接 `spawn('wsl.exe', …, { detached:true, stdio:'ignore',
 * windowsHide:true })`。
 *  - `windowsHide:true` → Node 以 CREATE_NO_WINDOW 启动，**不创建可见窗口，也不创建
 *    控制台宿主 conhost**（实测：MainWindowHandle=0，全机 napcat 相关 conhost 数量 0）；
 *  - `detached:true` + `unref()` → 父进程（DSH 后端）退出后会话继续存活；
 *  - 实测该 wsl.exe 常驻 6.3 MB、20s 窗口 CPU = 0.000s，NapCat 与 3001/6099 端口正常。
 *
 * 注意：WSL 在没有任何 Windows 侧 client 时会回收发行版内的进程（实测：直接
 * `setsid nohup … &` 后立刻退出 wsl.exe，进程会被回收），所以这个常驻 wsl.exe
 * **既是托管句柄、也是发行版的保活者**，不能改成「启动即退出」。
 */
function spawnWslDetached(args) {
  const ps = spawn('wsl.exe', args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, WSL_UTF8: '1' },
  });
  ps.unref();
  return ps;
}

/**
 * 构造 WSL 入口命令：`cd <cwd> && exec <entry>`，并把入口的 stdout/stderr
 * 重定向到发行版内的定长轮转日志。
 *
 * 作用：
 *  1. 可查 —— 原先 `stdio:'ignore'` 下 NapCat / QQ 的全部输出直接丢弃，出问题只能看黑窗；
 *     重定向后可在发行版里 `tail -f /var/log/napcat/console.log`。
 *  2. 兜底 —— 万一将来有代码路径又把某个控制台宿主引入进来（conhost 的 CPU 消耗与控制台
 *     输出量成正比，控制实验：静默 0.000s/30s，灌流最高 32.4% 单核），pty 上没有流量就等于没有消耗。
 *  3. 轮转 —— 单文件超过 maxBytes 时滚成 console.log.1（只留一代），常驻会话也不会撑满 /var/log。
 *
 * 实现约束（两条都是实测踩出来的，改动前先看 test/wsl-console-redirect-test.mjs）：
 *  1. **命令里不能出现双引号**。历史上这条命令曾被 `conhost.exe --headless` 承载，双引号会在
 *     宿主重解析命令行时被吃掉，整条命令在第一个 `"` 处截断（现象：目录建了、日志没建、wsl.exe 秒退）。
 *  2. **命令里不能出现 `$`**（变量、命令替换都不行）。`wsl.exe … -- bash -c <cmd>` 这条边界上
 *     `$` 会被**提前一轮展开**：`X=abc; echo L=$X` 在发行版里实测输出 `L=`，`echo literal-$-sign`
 *     实测输出 `literal-hBcsign`（`$-` 被展开成 bash 的选项串）。所以轮转判定不用 `$(stat …)`，
 *     改用不依赖变量的 `find … -size +Nc -exec mv …`。
 *
 * @param {string} cwdStr 已单引号转义的发行版内工作目录
 * @param {string} cmdStr 已单引号转义的入口命令
 * @param {{logPath?: string, maxBytes?: number}} [opts]
 * @returns {string} 可直接交给 `bash -c` 的完整命令
 */
export function buildWslEntryCommand(cwdStr, cmdStr, {
  logPath = WSL_CONSOLE_LOG,
  maxBytes = WSL_CONSOLE_LOG_MAX_BYTES,
} = {}) {
  const dir = logPath.slice(0, logPath.lastIndexOf('/')) || '/var/log';
  const fileName = logPath.slice(logPath.lastIndexOf('/') + 1);
  const cap = Number(maxBytes);
  if (!Number.isFinite(cap) || cap <= 0) throw new Error(`buildWslEntryCommand: maxBytes 非法 (${maxBytes})`);
  // 无引号写法的前提是路径里没有空格/引号/分号等会改变 shell 语义的字符：
  // 不合规就显式失败，而不是静默拼出一条会跑偏的命令。
  if (!/^\/[A-Za-z0-9_.\/-]+$/.test(logPath) || !/^[A-Za-z0-9_.-]+$/.test(fileName)) {
    throw new Error(`buildWslEntryCommand: logPath 只允许 [/A-Za-z0-9_.-] 且不带空格 (${logPath})`);
  }
  return [
    `mkdir -p ${dir}`,
    // 轮转：超过 maxBytes 就把 console.log 滚成 console.log.1（c 后缀 = 按字节）
    `find ${dir} -maxdepth 1 -name ${fileName} -size +${cap}c -exec mv -f {} {}.1 \\;`,
    `cd ${cwdStr} && exec ${cmdStr} >>${logPath} 2>&1`,
  ].join('; ');
}

/** 指定 WSL 发行版是否已注册 */
async function wslDistroExists(name) {
  const r = await wslExec(['--list', '--quiet'], { timeoutMs: 20000 });
  if (r.code !== 0) return false;
  return r.out.split(/\r?\n/).some((l) => l.trim() === name);
}

/** 指定 WSL 发行版是否在运行（不会触发启动） */
async function wslDistroRunning(name) {
  const r = await wslExec(['--list', '--running'], { timeoutMs: 20000 });
  if (r.code !== 0) return false;
  return r.out.split(/\r?\n/).some((l) => l.trim() === name);
}

/** 发行版内 NapCat 进程是否存活（仅在发行版已运行时调用，避免误启动） */
async function wslNapcatAlive() {
  // ⚠ 模式里的首字符必须用 [x] bracket 写法：`pgrep -f 'entrypoint.sh'` 会匹配到
  // 承载它的这条 `bash -c pgrep -f 'entrypoint.sh…'` 自身命令行，导致恒判「存活」，
  // 进而让 start() 误以为 NapCat 已在运行而跳过启动（0.3.x 不自动启动的真凶之一）。
  //
  // 不能用 `|| true`：那会让退出码恒为 0，把「探测本身失败」（无 pgrep / bash 报错 /
  // 超时被杀）与「确实没在跑」混为一谈，于是 start() 会在已有 NapCat 的发行版里
  // 再起一个（端口 3001/6099 冲突、QQ 重复登录、票据错乱）。
  // 现用显式哨兵区分三态，探测失败时按「存活」处理（失败安全，宁可少启动一次）。
  const r = await wslExec(['-d', WSL_DISTRO, '-u', 'root', '--', 'bash', '-c',
    `command -v pgrep >/dev/null 2>&1 || { echo __NO_PGREP__; exit 9; }; `
    + `pgrep -f '[e]ntrypoint\\.sh|[/]opt/QQ/qq|[n]apcat\\.mjs' | head -n1`], { timeoutMs: 30000 });
  const out = (r.out || '').trim();
  if (out.includes('__NO_PGREP__') || r.code === 9) {
    log.warn('发行版内无 pgrep，无法判断 NapCat 是否已在运行；按「已在运行」处理以避免重复启动');
    return true;
  }
  if (r.code !== 0 && r.code !== 1) { // pgrep 无匹配时退出码 1，属正常「未运行」
    log.warn(`探测 NapCat 进程失败 (code=${r.code})，按「已在运行」处理以避免重复启动: ${(r.err || '').slice(0, 160)}`);
    return true;
  }
  return out.length > 0;
}

/** Windows 路径 → 发行版内 /mnt 路径 */
function wslPath(winPath) {
  const p = String(winPath).replace(/\\/g, '/');
  const m = p.match(/^([A-Za-z]):\/(.*)$/);
  if (!m) return p;
  return `/mnt/${m[1].toLowerCase()}/${m[2]}`;
}

/**
 * 原子写 JSON（唯一临时名 + rename）。
 *
 * 同一份 webui.json / onebot11.json 存在多个写者（ensureConfigs、登录轮询、start），
 * 直接用 writeFile 有两个问题：① 与并发写者交错时互相覆盖旧快照（token /
 * autoLoginAccount 被冲掉）；② 读方可能读到写了一半的 JSON。rename 是原子的，
 * 可同时消除这两种竞态。
 * @param {string} file
 * @param {object} obj
 */
async function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await rename(tmp, file);
}

/**
 * WSL 发行版虚拟机 IP（缓存 30s）。
 * WSL2 的 localhost 转发中继不可靠（端口转发会静默失效，导致 WS 连接 1006 断开），
 * 网关侧应直连虚拟机 IP 绕过中继。发行版未运行时返回 null（绝不误启动发行版）。
 */
let wslIpCache = { ip: null, at: 0 };
async function getWslVmIp() {
  const now = Date.now();
  if (wslIpCache.ip && now - wslIpCache.at < 30000) return wslIpCache.ip;
  if (!(await wslDistroRunning(WSL_DISTRO).catch(() => false))) {
    wslIpCache = { ip: null, at: now };
    return null;
  }
  const r = await wslExec(['-d', WSL_DISTRO, '-u', 'root', '--', 'hostname', '-I'], { timeoutMs: 20000 });
  const ip = (r.out || '').trim().split(/\s+/).find((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s)) || null;
  wslIpCache = { ip, at: now };
  return ip;
}

/**
 * 下载文件到本地。
 *
 * 进度经 `onProgress` 回调上报，**不得**在函数体内直接引用调用方的 `progress`：
 * 本函数在模块作用域，而 `progress` 是 createNapCatProcessManager 工厂内的局部变量，
 * 模块级函数看不到工厂闭包 → 直接引用会抛 `ReferenceError: progress is not defined`
 * （无 Docker 机器走 WSL 慢路径安装时 100% 失败，且面板只显示不可诊断的报错）。
 * 导出以便测试。
 * @param {string} url
 * @param {string} dest
 * @param {{ log?: object, onProgress?: (p: { total?: number, bytes?: number }) => void }} [opts]
 */
export async function downloadToFile(url, dest, { log, onProgress } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
  const total = Number(res.headers.get('content-length') || 0);
  onProgress?.({ total });
  const out = createWriteStream(dest);
  let loaded = 0;
  for await (const chunk of res.body) {
    out.write(chunk);
    loaded += chunk.length;
    onProgress?.({ bytes: loaded });
  }
  await new Promise((ok, fail) => { out.end(() => ok()); out.on('error', fail); });
  log?.info(`已下载 ${dest} (${loaded} 字节)`);
}

/**
 * 校验 Windows 模式下 NapCat 是否已正确安装
 */
export function checkNapCatInstalled(installDir) {
  if (!installDir) return false;
  return (
    existsSync(join(installDir, 'node.exe')) &&
    existsSync(join(installDir, 'index.js')) &&
    existsSync(join(installDir, 'napcat', 'napcat.mjs'))
  );
}

/**
 * 工厂函数：创建 NapCat 进程管理器
 * @param {object} options
 * @param {object} [options.log] - 日志记录器
 * @param {function(): object} options.getConfig - 获取当前配置闭包
 * @param {object} [options.settingsStore] - SettingsStore 引用，用于将 token/webuiPort 同步回网关设置
 * @returns {object} NapCatProcessManager API 实例
 */
export function createNapCatProcessManager({ log = createLogger('napcat-proc'), getConfig, settingsStore }) {
  let isInstalling = false;
  let activeInstallPromise = null;
  let installedVersion = '';
  let lastError = null;

  let progress = {
    phase: 'idle', // 'idle' | 'resolving' | 'downloading' | 'extracting' | 'configuring' | 'done'
    bytes: 0,
    total: 0,
    layers: { done: 0, total: 0 },
  };

  // Windows 模式进程状态
  let childProc = null;
  // WSL 模式托管进程（powershell Hidden → wsl holder）
  let wslHolder = null;
  let pid = null;
  let isRunning = false;
  let userStopped = false;
  let restartCount = 0;
  let restartTimer = null;
  let resetCountTimer = null;
  let loginCheckTimer = null;

  /** 当前模式 */
  function getMode() {
    const mode = getConfig?.()?.napcat?.mode;
    if (mode === 'windows') return 'windows';
    if (mode === 'docker') return 'docker';
    return 'wsl';
  }

  /** docker 模式数据目录（config 挂载卷） */
  function getDockerDataDir() {
    const config = getConfig?.() || {};
    return resolveBotGatewayPath(config.napcat?.dockerDataDir, 'napcat-docker');
  }

  /** wsl 模式数据目录（rootfs/config/发行版 VHD） */
  function getWslDataDir() {
    const config = getConfig?.() || {};
    return resolveBotGatewayPath(config.napcat?.wslDataDir, 'napcat-wsl');
  }

  /** windows 模式安装目录 */
  function getWindowsInstallDir() {
    const config = getConfig?.() || {};
    return resolveBotGatewayPath(config.napcat?.installDir, 'napcat');
  }

  /**
   * 写/更新 WebUI 与 OneBot11 配置文件（wsl/docker 模式目录与 host 相同，windows 模式不同）
   */
  async function ensureConfigs() {
    const config = getConfig?.() || {};
    const mode = getMode();
    const containerized = mode === 'wsl' || mode === 'docker';
    const configDir = mode === 'wsl'
      ? join(getWslDataDir(), 'config')
      : mode === 'docker'
        ? join(getDockerDataDir(), 'config')
        : join(getWindowsInstallDir(), 'napcat', 'config');

    await mkdir(configDir, { recursive: true });

    // wsl/docker 模式监听 0.0.0.0（Linux 侧，经端口映射/WSL localhost 转发暴露到宿主机）；windows 模式仅本机回环
    const bindHost = containerized ? '0.0.0.0' : '127.0.0.1';
    const webuiPort = containerized ? CONTAINER_WEBUI_PORT : (config.napcat?.webuiPort || 6099);
    const wsPort = containerized ? CONTAINER_WS_PORT : (config.napcat?.wsPort || 3001);

    // 1. webui.json
    const webuiPath = join(configDir, 'webui.json');
    let webuiData = {};
    let isWebuiExist = false;

    if (existsSync(webuiPath)) {
      try {
        webuiData = JSON.parse(await readFile(webuiPath, 'utf8'));
        isWebuiExist = true;
      } catch {
        webuiData = {};
      }
    }

    let token = webuiData.token;
    if (!token) {
      token = randomUUID().replace(/-/g, '');
    }

    const needsWebuiUpdate = (
      !isWebuiExist ||
      webuiData.host !== bindHost ||
      Number(webuiData.port) !== Number(webuiPort) ||
      webuiData.token !== token
    );

    if (needsWebuiUpdate) {
      webuiData = { ...webuiData, host: bindHost, port: Number(webuiPort), token, loginRate: 10 };
      await writeJsonAtomic(webuiPath, webuiData);
      log.info(`已更新 webui.json (host: ${bindHost}, port: ${webuiPort})`);
    }

    // 2. onebot11.json（正向 WS 服务器，由网关适配器主动连接）
    const ob11Path = join(configDir, 'onebot11.json');
    let ob11Data = null;
    let isOb11Exist = false;

    if (existsSync(ob11Path)) {
      try {
        ob11Data = JSON.parse(await readFile(ob11Path, 'utf8'));
        isOb11Exist = true;
      } catch {
        ob11Data = null;
      }
    }

    // OneBot WS 访问令牌：旧实现写死 token: ''，等于把「以你的 QQ 身份收发消息、读群列表」
    // 的完整控制权向本机任意进程（容器网络下同网段主机）开放，无需任何凭据。
    // 令牌的唯一真源是 NapCat 侧 onebot11.json（它是服务端），网关侧 settings.accessToken
    // 必须与之相同；两者不一致时以 onebot11.json 为准自愈。
    const existingWsToken = String(ob11Data?.network?.websocketServers?.[0]?.token || '').trim();
    const settingsWsToken = String(config.adapters?.onebot11?.accessToken || '').trim();
    const wsToken = existingWsToken || settingsWsToken || randomUUID().replace(/-/g, '');

    const freshOb11 = {
      network: {
        websocketServers: [{
          name: 'dsh-gateway',
          enable: true,
          host: bindHost,
          port: Number(wsPort),
          token: wsToken,
          heartInterval: 30000,
          debug: false
        }],
        httpServers: [],
        websocketClients: []
      },
      musicSignUrl: '',
      enableLocalFile2Url: false,
      parseMultMsg: true
    };

    if (!isOb11Exist || !ob11Data || !Array.isArray(ob11Data.network?.websocketServers)) {
      ob11Data = freshOb11;
      await writeJsonAtomic(ob11Path, ob11Data);
      log.info(`已写入默认 onebot11.json (host: ${bindHost}, WS Port: ${wsPort}, 已启用访问令牌)`);
    } else {
      let changed = false;
      const wsServer = ob11Data.network.websocketServers[0];
      if (wsServer) {
        if (Number(wsServer.port) !== Number(wsPort)) { wsServer.port = Number(wsPort); changed = true; }
        if (wsServer.host !== bindHost) { wsServer.host = bindHost; changed = true; }
        if (wsServer.enable !== true) { wsServer.enable = true; changed = true; }
        if (String(wsServer.token || '') !== wsToken) { wsServer.token = wsToken; changed = true; }
      } else {
        ob11Data.network.websocketServers = freshOb11.network.websocketServers;
        changed = true;
      }
      if (changed) {
        await writeJsonAtomic(ob11Path, ob11Data);
        log.info(`已更新 onebot11.json (host: ${bindHost}, WS Port: ${wsPort})`);
      }
    }

    // 3. 把 WebUI token 与 OneBot WS 访问令牌一并同步回网关设置。
    //    合并为**一次** save：旧实现只同步 napcatWebui，且 settingsStore.save 会触发
    //    reconfigure（dispose + 重挂适配器），多次调用等于把正在跑的回合反复打断。
    if (settingsStore && typeof settingsStore.save === 'function') {
      const hostWebuiPort = config.napcat?.webuiPort || 6099;
      const targetUrl = `http://127.0.0.1:${hostWebuiPort}`;
      const patch = {};
      const cur = config.adapters?.onebot11 || {};
      if (cur.napcatWebui?.url !== targetUrl || cur.napcatWebui?.token !== token) {
        patch.napcatWebui = { url: targetUrl, token };
      }
      if (String(cur.accessToken || '') !== wsToken) {
        patch.accessToken = wsToken;
      }
      if (Object.keys(patch).length > 0) {
        await settingsStore.save({ adapters: { onebot11: patch } })
          .catch((e) => log.warn('同步 onebot11 凭据到 settingsStore 失败:', e.message));
      }
    }
  }

  /* ══════════════════════ Docker 模式实现 ══════════════════════ */

  /**
   * 容器是否存在
   */
  async function containerExists() {
    const r = await dockerExec(['ps', '-a', '--filter', `name=^/${CONTAINER_NAME}$`, '--format', '{{.Names}}']);
    return r.code === 0 && r.out.trim() === CONTAINER_NAME;
  }

  /**
   * 容器是否运行中
   */
  async function containerRunning() {
    const r = await dockerExec(['ps', '--filter', `name=^/${CONTAINER_NAME}$`, '--format', '{{.Names}}']);
    return r.code === 0 && r.out.trim() === CONTAINER_NAME;
  }

  /**
   * docker 模式安装：拉取镜像 + 生成配置 + 创建容器
   */
  async function installDocker() {
    // 1. 引擎
    progress = { ...progress, phase: 'resolving', layers: { done: 0, total: 0 } };
    const engineOk = await ensureDockerEngine({ log });
    if (!engineOk) {
      throw new Error('Docker 引擎不可用：请先安装并启动 Docker Desktop (https://www.docker.com/products/docker-desktop/)');
    }

    // 2. 拉取镜像（流式解析分层进度）
    progress = { ...progress, phase: 'downloading', bytes: 0, total: 0, layers: { done: 0, total: 0 } };
    log.info(`正在拉取 NapCat Docker 镜像: ${DOCKER_IMAGE} ...`);

    await new Promise((resolve, reject) => {
      const proc = spawn('docker', ['pull', DOCKER_IMAGE], { windowsHide: true });
      let totalLayers = 0;
      let doneLayers = 0;
      let errOut = '';
      const onLine = (line) => {
        line = line.trim();
        if (!line) return;
        if (/Pulling fs layer/.test(line)) totalLayers += 1;
        if (/Pull complete|Already exists/.test(line)) {
          doneLayers += 1;
          progress.layers = { done: doneLayers, total: totalLayers };
        }
        if (/^Status:/.test(line)) log.info(line);
      };
      let buf = '';
      const pump = (d) => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        lines.forEach(onLine);
      };
      proc.stdout.on('data', pump);
      proc.stderr.on('data', pump);
      proc.on('close', (code) => {
        if (buf) onLine(buf);
        if (code === 0) resolve();
        else reject(new Error(`docker pull 失败 (exit ${code}): ${errOut.slice(-300)}`));
      });
      proc.on('error', (err) => reject(new Error(`无法启动 docker: ${err.message}`)));
      // stderr 累积（错误时用于诊断）
      proc.stderr.on('data', (d) => { errOut += d.toString(); });
    });

    // 3. 生成配置
    progress = { ...progress, phase: 'configuring' };
    await ensureConfigs();

    // 4. 创建容器（若已存在先删除，保证端口/卷配置最新）
    progress = { ...progress, phase: 'extracting' };
    const config = getConfig?.() || {};
    const dataDir = getDockerDataDir();
    const hostWsPort = config.napcat?.wsPort || 3001;
    const hostWebuiPort = config.napcat?.webuiPort || 6099;

    if (await containerExists()) {
      log.info('删除旧容器以应用最新配置...');
      await dockerExec(['rm', '-f', CONTAINER_NAME], { timeoutMs: 30000 });
    }

    const r = await dockerExec([
      'run', '-d',
      '--name', CONTAINER_NAME,
      '--restart', 'unless-stopped',
      '-p', `${hostWsPort}:${CONTAINER_WS_PORT}`,
      '-p', `${hostWebuiPort}:${CONTAINER_WEBUI_PORT}`,
      '-v', `${join(dataDir, 'config')}:/app/napcat/config`,
      '-v', `${join(dataDir, 'qqdata')}:/app/.config/QQ`,
      DOCKER_IMAGE,
    ], { timeoutMs: 60000 });

    if (r.code !== 0) {
      throw new Error(`docker run 失败: ${r.out.slice(-300)}`);
    }
    log.info(`容器 ${CONTAINER_NAME} 已创建 (WS: 127.0.0.1:${hostWsPort}, WebUI: 127.0.0.1:${hostWebuiPort})`);

    progress = { ...progress, phase: 'done' };
    installedVersion = 'docker-latest';
    return { ok: true, mode: 'docker' };
  }

  /* ══════════════════════ WSL 模式实现 ══════════════════════ */

  /**
   * 镜像是否存在（docker 模式快路径用）
   */
  async function dockerImageExists() {
    const r = await dockerExec(['images', DOCKER_IMAGE, '-q'], { timeoutMs: 15000 });
    return r.code === 0 && r.out.trim().length > 0;
  }

  /**
   * 读取 Docker 镜像的入口配置（Entrypoint/Cmd/Env/WorkingDir），供 WSL 启动命令使用
   */
  async function dockerInspectImageConfig() {
    const r = await dockerExec(['inspect', DOCKER_IMAGE, '--format', '{{json .Config}}'], { timeoutMs: 15000 });
    if (r.code !== 0) return null;
    try {
      const c = JSON.parse(r.out);
      return {
        entrypoint: Array.isArray(c.Entrypoint) ? c.Entrypoint : [],
        cmd: Array.isArray(c.Cmd) ? c.Cmd : [],
        env: Array.isArray(c.Env) ? c.Env : [],
        workingDir: c.WorkingDir || '/app',
      };
    } catch {
      return null;
    }
  }

  /**
   * 快路径：从本机 Docker 导出镜像 rootfs（容器或镜像存在时零下载）
   * 注意 docker export 不包含挂载卷内容（config/qqdata），正好使用镜像内的出厂默认值。
   */
  async function exportDockerRootfs(rootfsTar) {
    log.info('检测到本机 Docker 已有 NapCat 镜像，直接导出为 WSL rootfs（零下载）...');
    let exportTarget = CONTAINER_NAME;
    let tmpContainer = null;
    if (!(await containerExists())) {
      const cr = await dockerExec(['create', '--name', 'napcat-export-tmp', DOCKER_IMAGE], { timeoutMs: 60000 });
      if (cr.code !== 0) throw new Error(`docker create 临时容器失败: ${cr.out.slice(-300)}`);
      exportTarget = 'napcat-export-tmp';
      tmpContainer = exportTarget;
    }
    try {
      await new Promise((resolveExport, rejectExport) => {
        const proc = spawn('docker', ['export', '-o', rootfsTar, exportTarget], { windowsHide: true });
        let errOut = '';
        proc.stderr.on('data', (d) => { errOut += d.toString(); });
        // 导出无原生进度：轮询文件大小回报（约 2-3GB，1-2 分钟）
        const poll = setInterval(async () => {
          try { progress.bytes = (await stat(rootfsTar)).size; } catch {}
        }, 2000);
        proc.on('close', (code) => {
          clearInterval(poll);
          if (code === 0) resolveExport();
          else rejectExport(new Error(`docker export 失败 (exit ${code}): ${errOut.slice(-300)}`));
        });
        proc.on('error', (err) => { clearInterval(poll); rejectExport(new Error(`无法启动 docker: ${err.message}`)); });
      });
    } finally {
      if (tmpContainer) await dockerExec(['rm', '-f', tmpContainer], { timeoutMs: 30000 });
    }
    log.info(`rootfs 导出完成: ${rootfsTar}`);
  }

  /**
   * 慢路径：无 Docker 时经 Alpine 构建器发行版从 Docker Hub 直拉镜像并合并层。
   * 产出 <dataDir>/rootfs.tar + image-config.json（含入口配置）。
   */
  async function installWslFromRegistry(dataDir, rootfsTar) {
    log.info('本机无 Docker —— 经 Alpine 构建器从 Docker Hub 直拉 NapCat 镜像（插件内置，无需安装任何软件）...');

    // 1. 下载 Alpine minirootfs（~3.5MB 引导环境）并解压为 .tar
    const builderDir = join(dataDir, 'builder');
    await mkdir(builderDir, { recursive: true });
    const alpineGz = join(builderDir, 'alpine.tar.gz');
    const alpineTar = join(builderDir, 'alpine.tar');
    await downloadToFile(ALPINE_MINIROOTFS_URL, alpineGz, {
      log,
      onProgress: (p) => {
        if (p.total) progress.total = p.total;
        if (p.bytes) progress.bytes = p.bytes;
      },
    });
    await writeFile(alpineTar, gunzipSync(await readFile(alpineGz)));
    await unlink(alpineGz).catch(() => {});

    // 2. 导入构建器发行版
    if (await wslDistroExists(WSL_BUILDER_DISTRO)) {
      await wslExec(['--unregister', WSL_BUILDER_DISTRO], { timeoutMs: 60000 });
    }
    let r = await wslExec(['--import', WSL_BUILDER_DISTRO, builderDir, alpineTar], { timeoutMs: 120000 });
    if (r.code !== 0) throw new Error(`导入 Alpine 构建器失败: ${(r.err || r.out).slice(0, 300)}`);

    // 3. 构建器内执行镜像拉取 + 层合并脚本
    const scriptPath = join(builderDir, 'install.sh');
    const script = [
      '#!/bin/sh',
      'set -e',
      `WIN_DATA="$1"`,
      'REPO=mlikiowa/napcat-docker',
      'TAG=latest',
      'apk add --no-cache curl jq >/dev/null 2>&1 || true',
      'TOKEN=$(curl -sf "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${REPO}:pull" | jq -r .token)',
      '[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "ERR_TOKEN"; exit 1; }',
      `ACCEPT='application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json'`,
      'fetch() { curl -sfL -H "Authorization: Bearer $TOKEN" -H "Accept: $ACCEPT" "$1" -o "$2"; }',
      'fetch "https://registry-1.docker.io/v2/${REPO}/manifests/${TAG}" /tmp/manifest.json',
      'AMD64=$(jq -r ".manifests[]? | select(.platform.os==\\"linux\\" and .platform.architecture==\\"amd64\\") | .digest" /tmp/manifest.json | head -n1)',
      'if [ -n "$AMD64" ] && [ "$AMD64" != "null" ]; then',
      '  fetch "https://registry-1.docker.io/v2/${REPO}/manifests/${AMD64}" /tmp/manifest.json',
      'fi',
      'CONFIG=$(jq -r .config.digest /tmp/manifest.json)',
      '[ -n "$CONFIG" ] && [ "$CONFIG" != "null" ] || { echo "ERR_MANIFEST"; exit 1; }',
      'fetch "https://registry-1.docker.io/v2/${REPO}/blobs/${CONFIG}" "${WIN_DATA}/image-config.json"',
      'LAYERS=$(jq -r ".layers[].digest" /tmp/manifest.json)',
      'TOTAL=$(echo "$LAYERS" | grep -c .)',
      'echo "TOTAL_LAYERS=${TOTAL}"',
      'mkdir -p /rootfs',
      'i=0',
      'for dg in $LAYERS; do',
      '  i=$((i+1))',
      '  echo "LAYER ${i}/${TOTAL}"',
      '  fetch "https://registry-1.docker.io/v2/${REPO}/blobs/${dg}" /tmp/layer.bin',
      '  rm -rf /tmp/layer && mkdir -p /tmp/layer',
      '  tar -xzf /tmp/layer.bin -C /tmp/layer 2>/dev/null || tar -xf /tmp/layer.bin -C /tmp/layer',
      '  (cd /tmp/layer && find . -name ".wh.*" 2>/dev/null | while read wh; do',
      '    dir=$(dirname "$wh"); base=$(basename "$wh")',
      '    if [ "$base" = ".wh..wh..opq" ]; then',
      '      find "/rootfs/$dir" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true',
      '    else',
      '      rm -rf "/rootfs/$dir/${base#.wh.}" 2>/dev/null || true',
      '    fi',
      '    rm -f "$wh"',
      '  done)',
      '  (cd /tmp/layer && cp -a . /rootfs/)',
      'done',
      'echo "PACKING"',
      'cd /rootfs && tar -cf "${WIN_DATA}/rootfs.tar" .',
      'echo "DONE"',
    ].join('\n');
    await writeFile(scriptPath, script + '\n', 'utf8');

    // 流式解析脚本输出（TOTAL_LAYERS / LAYER i/N → progress.layers）
    await new Promise((resolveScript, rejectScript) => {
      const proc = spawn('wsl.exe', ['-d', WSL_BUILDER_DISTRO, '-u', 'root', '--', 'sh', wslPath(scriptPath), wslPath(dataDir)], {
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: '1' },
      });
      let buf = '';
      let errOut = '';
      const onLine = (line) => {
        line = line.trim();
        if (!line) return;
        const lm = line.match(/^LAYER (\d+)\/(\d+)$/);
        if (lm) {
          progress.layers = { done: Number(lm[1]) - 1, total: Number(lm[2]) };
          return;
        }
        if (line === 'PACKING') log.info('镜像层合并完成，正在打包 rootfs.tar ...');
        else if (line === 'DONE') log.info('rootfs.tar 打包完成');
        else if (/^TOTAL_LAYERS=/.test(line)) progress.layers = { done: 0, total: Number(line.split('=')[1]) || 0 };
        else if (/^ERR_/.test(line)) errOut += line + ' ';
        else log.info(`[builder] ${line}`);
      };
      const pump = (d) => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        lines.forEach(onLine);
      };
      proc.stdout.on('data', pump);
      proc.stderr.on('data', (d) => { errOut += d.toString(); });
      const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 60 * 60 * 1000);
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (buf) onLine(buf);
        if (code === 0) resolveScript();
        else rejectScript(new Error(`镜像拉取脚本失败 (exit ${code}): ${errOut.slice(-400)}`));
      });
      proc.on('error', (err) => { clearTimeout(timer); rejectScript(new Error(`无法启动 wsl.exe: ${err.message}`)); });
    });

    // 4. 清理构建器
    await wslExec(['--unregister', WSL_BUILDER_DISTRO], { timeoutMs: 60000 });
    await unlink(alpineTar).catch(() => {});
    if (!existsSync(rootfsTar)) throw new Error('构建器未产出 rootfs.tar');
  }

  /**
   * 同步 Windows 侧配置文件进 WSL 发行版（/app/napcat/config）
   *
   * 旧实现结尾的 `2>/dev/null; true` 会把退出码强制为 0，使下方 `r.code !== 0` 的告警
   * **永远不可能触发**——cp 失败也被记成「配置已同步」，用户改的设置静默不生效。
   * 现改为逐文件复制 + `[ -s ]` 落地校验，并用 OK:/FAIL: 标记如实上报（不依赖退出码）。
   * @returns {Promise<boolean>} 是否全部同步成功
   */
  async function syncConfigsToDistro() {
    const configDir = join(getWslDataDir(), 'config');
    const src = wslPath(configDir);
    const files = ['webui.json', 'onebot11.json'];
    const script = [
      'mkdir -p /app/napcat/config',
      'for f in webui.json onebot11.json; do',
      `  if cp -f "${src}/$f" "/app/napcat/config/$f" 2>/dev/null && [ -s "/app/napcat/config/$f" ]; then`,
      '    echo "OK:$f"',
      '  else',
      '    echo "FAIL:$f"',
      '  fi',
      'done',
    ].join('\n');
    const r = await wslExec(['-d', WSL_DISTRO, '-u', 'root', '--', 'bash', '-c', script], { timeoutMs: 60000 });

    if (r.code !== 0) {
      log.warn('同步配置进 WSL 发行版异常（NapCat 将沿用旧配置）:', (r.err || r.out || '').trim().slice(0, 200));
      return false;
    }
    const failed = String(r.out || '')
      .split('\n')
      .filter((l) => l.startsWith('FAIL:'))
      .map((l) => l.slice(5).trim());
    if (failed.length === files.length) {
      log.warn(`同步配置进 WSL 发行版失败，NapCat 将沿用旧配置: ${failed.join(', ')}`);
      return false;
    }
    if (failed.length > 0) {
      // 部分缺失通常是该文件尚未生成（如尚未登录过），提示但不算失败
      log.warn(`部分配置未同步进 WSL 发行版（可能尚未生成）: ${failed.join(', ')}`);
      return true;
    }
    log.info('配置已同步进 WSL 发行版 (/app/napcat/config)');
    return true;
  }

  /**
   * wsl 模式安装：WSL2 就绪检查 → 获取 rootfs（Docker 快路径 / Registry 慢路径）→ 导入发行版 → 配置
   */
  async function installWsl() {
    // 1. WSL 就绪检查
    progress = { ...progress, phase: 'resolving', layers: { done: 0, total: 0 } };
    if (!(await isWslAvailable())) {
      throw new Error('WSL 不可用：WSL2 是 Windows 内置组件 —— 请以管理员身份运行 "wsl --install" 并重启后再试');
    }

    const dataDir = getWslDataDir();
    await mkdir(dataDir, { recursive: true });
    const rootfsTar = join(dataDir, 'rootfs.tar');

    // 2. 已有发行版则注销重装
    if (await wslDistroExists(WSL_DISTRO)) {
      log.info(`注销已有 WSL 发行版 ${WSL_DISTRO} ...`);
      await wslExec(['--unregister', WSL_DISTRO], { timeoutMs: 120000 });
    }

    // 3. 获取 rootfs
    progress = { ...progress, phase: 'downloading', bytes: 0, total: 0, layers: { done: 0, total: 0 } };
    const engineOk = await isDockerEngineReady().catch(() => false);
    if (engineOk && ((await containerExists()) || (await dockerImageExists()))) {
      // 快路径：本机 Docker 已有镜像 → 直接导出
      await exportDockerRootfs(rootfsTar);
      const imgCfg = await dockerInspectImageConfig();
      if (imgCfg) await writeFile(join(dataDir, 'image-config.json'), JSON.stringify(imgCfg, null, 2), 'utf8');
    } else {
      // 慢路径：经 Alpine 构建器从 Docker Hub 直拉
      await installWslFromRegistry(dataDir, rootfsTar);
    }

    // 4. 导入为 WSL 发行版（VHD 落在 dataDir/distro）
    progress = { ...progress, phase: 'extracting' };
    const r = await wslExec(['--import', WSL_DISTRO, join(dataDir, 'distro'), rootfsTar], { timeoutMs: 15 * 60 * 1000 });
    if (r.code !== 0) {
      throw new Error(`wsl --import 失败: ${(r.err || r.out).slice(0, 400)}`);
    }
    log.info(`WSL 发行版 ${WSL_DISTRO} 导入完成 (VHD: ${join(dataDir, 'distro')})`);

    // 5. 生成并同步配置
    progress = { ...progress, phase: 'configuring' };
    await ensureConfigs();
    await syncConfigsToDistro();

    // 6. 清理临时 tar（数据已进 VHD）+ 写安装标记
    await unlink(rootfsTar).catch(() => {});
    await writeFile(join(dataDir, 'installed.marker'), new Date().toISOString(), 'utf8').catch(() => {});

    progress = { ...progress, phase: 'done' };
    installedVersion = 'wsl-latest';
    return { ok: true, mode: 'wsl' };
  }

  /**
   * 预暖 WSL 发行版（幂等）：未运行时用完全无窗口的方式冷启动，
   * 避免后续任何 wsl.exe 调用（syncConfigsToDistro / 探测 / 托管进程）
   * 触发可见控制台窗口。发行版已在运行则直接返回。
   */
  async function prewarmWslDistro() {
    if (await wslDistroRunning(WSL_DISTRO).catch(() => false)) return;
    log.info(`预暖 WSL 发行版 ${WSL_DISTRO}（无窗口冷启动）...`);
    spawnWslDetached(['-d', WSL_DISTRO, '-u', 'root', '--', 'true']);
    // 等待发行版进入运行态（最多 60s；WSL 冷启动通常 3-10s）
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await wslDistroRunning(WSL_DISTRO).catch(() => false)) {
        log.info(`WSL 发行版 ${WSL_DISTRO} 已就绪（无窗口）`);
        return;
      }
    }
    log.warn(`预暖超时：WSL 发行版 ${WSL_DISTRO} 未在 60s 内进入运行态`);
  }

  /**
   * 构造并启动 WSL 内的 NapCat（常驻隐藏 wsl.exe 托管进程持有发行版会话）
   */
  async function startWslNapcat() {
    await prewarmWslDistro();

    const { cwdStr, cmdStr } = await resolveWslLaunchSpec();

    if (wslHolder) { try { wslHolder.removeAllListeners('exit'); } catch {} }

    // 常驻隐藏 wsl.exe：进程生命周期 = entrypoint 生命周期 = NapCat 生命周期，
    // 同时它也是该发行版的保活者（WSL 在没有 Windows 侧 client 时会回收发行版内进程）。
    // 不套 conhost --headless：那会把控制台变成输出出口，CPU 随日志量线性上涨（实测 0.25 核）。
    // 入口输出重定向到发行版内轮转日志（buildWslEntryCommand），既不刷屏也留证据。
    const holder = spawnWslDetached(['-d', WSL_DISTRO, '-u', 'root', '--', 'bash', '-c', buildWslEntryCommand(cwdStr, cmdStr)]);
    wslHolder = holder;
    holder.on('error', (e) => log.error('NapCat 托管进程报错:', e.message));
    holder.on('exit', (code) => {
      if (wslHolder === holder) wslHolder = null;
      isRunning = false;
      if (loginCheckTimer) { clearInterval(loginCheckTimer); loginCheckTimer = null; }
      log.warn(`NapCat WSL 托管进程退出 (code=${code})`);
      // 意外退出（非用户 stop）→ 指数退避自动重启（等价 docker --restart 策略）
      if (userStopped) return;
      restartCount++;
      if (restartCount <= 5) {
        const delay = Math.min(60000, 5000 * Math.pow(2, restartCount - 1));
        log.warn(`将在 ${delay / 1000}s 后尝试第 ${restartCount}/5 次自动重启 NapCat...`);
        if (restartTimer) clearTimeout(restartTimer);
        restartTimer = setTimeout(() => {
          start().catch((err) => log.error('自动重启 NapCat 失败:', err));
        }, delay);
      } else {
        lastError = 'NapCat 在 WSL 内反复崩溃，已达最大重试上限 5 次';
        log.error(lastError);
      }
    });

    isRunning = true;
    log.info(`NapCat 已在 WSL 发行版 ${WSL_DISTRO} 内启动（入口: ${cmdStr}，无窗口，控制台日志: ${WSL_CONSOLE_LOG}）`);

    // 稳定运行 60s 后清零崩溃计数（与 windows 模式一致）
    if (resetCountTimer) clearTimeout(resetCountTimer);
    resetCountTimer = setTimeout(() => {
      if (isRunning) restartCount = 0;
    }, 60000);

    startLoginStatusPolling();
  }

  /** 解析 WSL 内启动入口（image-config.json；缺省 bash entrypoint.sh / /app） */
  async function resolveWslLaunchSpec() {
    let entry = ['bash', 'entrypoint.sh'];
    let cwd = '/app';
    try {
      const cfgPath = join(getWslDataDir(), 'image-config.json');
      if (existsSync(cfgPath)) {
        const c = JSON.parse(await readFile(cfgPath, 'utf8'));
        if (Array.isArray(c.entrypoint) && c.entrypoint.length) entry = c.entrypoint;
        else if (Array.isArray(c.cmd) && c.cmd.length) entry = c.cmd;
        if (c.workingDir) cwd = c.workingDir;
      }
    } catch {}
    // workingDir 来自 docker inspect / rootfs 内 image-config.json，属外部可影响数据，
    // 直接插值进 `bash -c "cd ${cwd} && …"` 等于把镜像元数据当命令执行（WSL 内 root 注入）。
    // 与 entry/cmd 同等对待：白名单校验 + 单引号转义。
    if (!/^\/[A-Za-z0-9_./-]*$/.test(String(cwd))) {
      log.warn(`image-config.json 的 workingDir 非法（含可疑字符），已回落 /app: ${String(cwd).slice(0, 120)}`);
      cwd = '/app';
    }
    const cmdStr = entry.map((s) => `'${String(s).replace(/'/g, "'\\''")}'`).join(' ');
    const cwdStr = `'${String(cwd).replace(/'/g, "'\\''")}'`;
    return { cwd, cwdStr, cmdStr };
  }

  /**
   * windows 模式安装：下载 NapCat.Shell.Windows.Node.zip 并解压
   */
  async function installWindows() {
    const installDir = getWindowsInstallDir();
    const config = getConfig?.() || {};
    let version = config.napcat?.version ? String(config.napcat.version).replace(/^v/, '') : '';

    // 1. 获取最新版本号
    if (!version) {
      log.info('正在向 jsdelivr API 获取 NapCatQQ 最新版本号...');
      try {
        const data = await fetchJson('https://data.jsdelivr.com/v1/packages/gh/NapNeko/NapCatQQ', { timeout: 10000 });
        if (data?.versions?.[0]?.version) {
          version = String(data.versions[0].version).replace(/^v/, '');
        }
      } catch (e) {
        log.warn('无法获取 NapCatQQ 最新版本号:', e.message);
      }
    }
    if (!version) {
      throw new Error('获取 NapCat 版本失败，请在设置中手动填入版本号');
    }
    installedVersion = version;
    log.info(`解析到目标安装版本: v${version}`);

    // 2. 构建下载地址与镜像
    const rawUrl = `https://github.com/NapNeko/NapCatQQ/releases/download/v${version}/NapCat.Shell.Windows.Node.zip`;
    let mirror = config.napcat?.mirror || '';
    if (mirror && !mirror.endsWith('/')) mirror += '/';
    const downloadUrl = mirror ? (mirror + rawUrl) : rawUrl;

    // 3. 下载 zip
    progress = { ...progress, phase: 'downloading', bytes: 0, total: 0, layers: { done: 0, total: 0 } };
    await mkdir(installDir, { recursive: true });
    const zipPath = join(installDir, 'download.zip');
    log.info(`正在下载: ${downloadUrl} -> ${zipPath}`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15 * 60 * 1000);
    const res = await fetch(downloadUrl, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!res.ok) {
      throw new Error(`下载 NapCat 压缩包失败 HTTP ${res.status}: ${res.statusText}`);
    }

    const totalHeader = Number(res.headers.get('content-length') || 0);
    progress.total = totalHeader;

    const outStream = createWriteStream(zipPath);
    let loaded = 0;
    try {
      for await (const chunk of res.body) {
        outStream.write(chunk);
        loaded += chunk.length;
        progress.bytes = loaded;
      }
      await new Promise((resResolve, resReject) => {
        outStream.end(() => resResolve());
        outStream.on('error', resReject);
      });
    } catch (err) {
      outStream.destroy();
      await unlink(zipPath).catch(() => {});
      throw err;
    }
    log.info(`下载完成，共计 ${loaded} 字节，准备解压...`);

    // 4. bsdtar 解压
    progress = { ...progress, phase: 'extracting', bytes: loaded, total: progress.total || loaded };
    log.info('正在调用 System32/tar.exe 解压文件...');
    await new Promise((resolveExtract, rejectExtract) => {
      const tarProc = spawn('C:/Windows/System32/tar.exe', ['-xf', zipPath, '-C', installDir], { windowsHide: true });
      let stderrMsg = '';
      tarProc.stderr.on('data', (d) => stderrMsg += d.toString());
      tarProc.on('close', (code) => {
        if (code === 0) resolveExtract();
        else rejectExtract(new Error(`bsdtar 解压失败 (exit ${code}): ${stderrMsg}`));
      });
      tarProc.on('error', (err) => rejectExtract(new Error(`无法启动 tar.exe: ${err.message}`)));
    });

    // 5. 校验安装结果
    if (!checkNapCatInstalled(installDir)) {
      throw new Error('解压已完成，但核心文件结构不完整 (缺少 node.exe / index.js / napcat/napcat.mjs)');
    }

    // 6. 生成配置文件
    progress = { ...progress, phase: 'configuring' };
    await ensureConfigs();

    // 7. 清理 zip
    await unlink(zipPath).catch(() => {});

    progress = { ...progress, phase: 'done' };
    log.info(`NapCat v${version} 安装完成（windows 模式）`);
    return { ok: true, version };
  }

  /**
   * 执行一键安装全流程 (幂等)
   */
  function install() {
    if (isInstalling && activeInstallPromise) {
      log.info('安装流程已在进行中，返回现有安装任务 Promise');
      return activeInstallPromise;
    }

    isInstalling = true;
    lastError = null;
    progress = { phase: 'resolving', bytes: 0, total: 0, layers: { done: 0, total: 0 } };

    activeInstallPromise = (async () => {
      try {
        const mode = getMode();
        const result = mode === 'windows'
          ? await installWindows()
          : mode === 'docker'
            ? await installDocker()
            : await installWsl();
        progress.phase = 'done';
        return result;
      } catch (e) {
        log.error('NapCat 安装过程出错:', e);
        lastError = e.message;
        progress.phase = 'idle';
        throw e;
      } finally {
        isInstalling = false;
        activeInstallPromise = null;
      }
    })();

    return activeInstallPromise;
  }

  /* ══════════════════════ 启动 / 停止 ══════════════════════ */

  /**
   * 启动 NapCat（wsl 模式 = 常驻 wsl.exe 托管进程；docker 模式 = docker start；windows 模式 = spawn node.exe）
   */
  async function start() {
    const config = getConfig?.() || {};
    if (config.napcat?.enabled === false) {
      log.info('napcat.enabled 为 false，跳过进程启动');
      return;
    }

    if (getMode() === 'wsl') {
      // wsl 模式
      // 用户/重启主动发起启动 → 解除 stop 标记，恢复崩溃自动重启监管
      userStopped = false;
      const dataDir = getWslDataDir();
      const installed = existsSync(join(dataDir, 'installed.marker')) || (await wslDistroExists(WSL_DISTRO));
      if (!installed) {
        throw new Error('WSL 发行版尚未安装，请先执行一键安装');
      }

      // 迁移：旧 docker 模式容器若在运行则停掉，释放 3001/6099 端口
      const engineOk = await isDockerEngineReady().catch(() => false);
      if (engineOk && (await containerRunning())) {
        log.info('检测到 docker 容器 napcat-dsh 仍在运行（docker 模式遗留），正在停止以释放端口...');
        await dockerExec(['stop', '-t', '5', CONTAINER_NAME], { timeoutMs: 60000 });
      }

      await ensureConfigs();

      // 预暖发行版（无窗口冷启动），确保后续 syncConfigsToDistro / 托管启动
      // 不会因冷启动而弹出 WSL 控制台窗口
      await prewarmWslDistro();

      // 判断 NapCat 是否已在发行版内运行（发行版运行中才探测，避免误启动发行版）
      let napcatRunning = false;
      if (await wslDistroRunning(WSL_DISTRO)) {
        napcatRunning = await wslNapcatAlive().catch(() => false);
      }
      if (napcatRunning) {
        log.info(`WSL 发行版 ${WSL_DISTRO} 内 NapCat 已在运行中`);
        isRunning = true;
        startLoginStatusPolling();
        return;
      }

      await syncConfigsToDistro();
      await startWslNapcat();
      return;
    }

    if (getMode() === 'docker') {
      // docker 模式
      if (!(await containerExists())) {
        throw new Error('NapCat 容器尚未创建，请先执行安装');
      }
      const engineOk = await ensureDockerEngine({ log });
      if (!engineOk) {
        throw new Error('Docker 引擎不可用，无法启动 NapCat');
      }
      await ensureConfigs();
      if (!(await containerRunning())) {
        const r = await dockerExec(['start', CONTAINER_NAME], { timeoutMs: 60000 });
        if (r.code !== 0) {
          throw new Error(`docker start 失败: ${r.out.slice(-200)}`);
        }
        log.info(`NapCat 容器 ${CONTAINER_NAME} 已启动`);
      } else {
        log.info(`NapCat 容器 ${CONTAINER_NAME} 已在运行中`);
      }
      isRunning = true;
      startLoginStatusPolling();
      return;
    }

    // windows 模式
    const installDir = getWindowsInstallDir();
    if (!checkNapCatInstalled(installDir)) {
      throw new Error('NapCat 未安装（windows 模式），请先执行安装或切换到 docker 模式');
    }

    if (isRunning && childProc) {
      log.info(`NapCat 进程已在运行中 (PID: ${pid})`);
      return;
    }

    userStopped = false;

    // 清理残留进程
    const pidPath = join(installDir, 'napcat.pid');
    let oldPid = null;
    if (existsSync(pidPath)) {
      try { oldPid = Number((await readFile(pidPath, 'utf8')).trim()); } catch {}
    }

    if (oldPid) {
      let alive = false;
      try { process.kill(oldPid, 0); alive = true; } catch {}
      if (alive) {
        log.warn(`探查到残留 NapCat 进程 (PID: ${oldPid})，正在强杀清理...`);
        await new Promise((resolveKill) => {
          const tk = spawn('taskkill', ['/F', '/T', '/PID', String(oldPid)], { windowsHide: true });
          // spawn 失败（taskkill 缺失/被 EDR 拦）只发 'error'、不发 'close'：
          // 不监听就会永挂 Promise，且 'error' 无监听器会抛未捕获异常终止进程。
          const done = () => { clearTimeout(guard); resolveKill(); };
          const guard = setTimeout(done, 15000);
          tk.on('error', (e) => { log.warn('taskkill 启动失败:', e.message); done(); });
          tk.on('close', done);
        });
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    await ensureConfigs();

    const nodeExe = join(installDir, 'node.exe');
    log.info(`正在启动 NapCat 托管进程: ${nodeExe} index.js (cwd: ${installDir})`);

    childProc = spawn(nodeExe, ['index.js'], {
      cwd: installDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });

    pid = childProc.pid;
    isRunning = true;
    await writeFile(pidPath, String(pid), 'utf8').catch(() => {});
    log.info(`NapCat 进程启动成功 (PID: ${pid})`);

    if (resetCountTimer) clearTimeout(resetCountTimer);
    resetCountTimer = setTimeout(() => {
      if (isRunning) {
        log.info('NapCat 进程已稳定持续运行 10 分钟，重置自动重启计数器');
        restartCount = 0;
      }
    }, 10 * 60 * 1000);

    startLoginStatusPolling();

    childProc.on('exit', (code, signal) => {
      log.warn(`NapCat 进程退出 (code=${code}, signal=${signal})`);
      isRunning = false;
      pid = null;
      childProc = null;
      if (loginCheckTimer) { clearInterval(loginCheckTimer); loginCheckTimer = null; }
      unlink(pidPath).catch(() => {});

      if (!userStopped) {
        restartCount++;
        if (restartCount <= 5) {
          const delay = Math.min(60000, 5000 * Math.pow(2, restartCount - 1));
          log.warn(`NapCat 意外退出，将在 ${delay / 1000}s 后尝试第 ${restartCount}/5 次自动重启...`);
          if (restartTimer) clearTimeout(restartTimer);
          restartTimer = setTimeout(() => {
            start().catch((err) => log.error('自动重启 NapCat 失败:', err));
          }, delay);
        } else {
          lastError = 'NapCat 进程反复崩溃退出，已达到最大重试上限 5 次';
          log.error(lastError);
        }
      }
    });

    childProc.on('error', (err) => {
      log.error('NapCat 进程报错:', err);
      lastError = err.message;
    });
  }

  /**
   * 停止 NapCat（wsl 模式 = wsl --terminate；docker 模式 = docker stop；windows 模式 = taskkill）
   */
  async function stop() {
    userStopped = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (resetCountTimer) { clearTimeout(resetCountTimer); resetCountTimer = null; }
    if (loginCheckTimer) { clearInterval(loginCheckTimer); loginCheckTimer = null; }

    if (getMode() === 'wsl') {
      if (await wslDistroExists(WSL_DISTRO)) {
        const r = await wslExec(['--terminate', WSL_DISTRO], { timeoutMs: 60000 });
        if (r.code === 0) log.info(`WSL 发行版 ${WSL_DISTRO} 已停止`);
        else log.warn(`wsl --terminate 返回码 ${r.code}: ${(r.err || r.out).slice(0, 200)}`);
      }
      isRunning = false;
      return;
    }

    if (getMode() === 'docker') {
      if (await containerExists()) {
        const r = await dockerExec(['stop', '-t', '10', CONTAINER_NAME], { timeoutMs: 60000 });
        if (r.code === 0) log.info(`NapCat 容器 ${CONTAINER_NAME} 已停止`);
        else log.warn(`docker stop 返回码 ${r.code}: ${r.out.slice(-200)}`);
      }
      return;
    }

    // windows 模式
    const installDir = getWindowsInstallDir();
    const pidPath = join(installDir, 'napcat.pid');
    let killPid = pid;
    if (!killPid && existsSync(pidPath)) {
      try { killPid = Number((await readFile(pidPath, 'utf8')).trim()); } catch {}
    }

    if (killPid) {
      log.info(`正在停止 NapCat 进程 (PID: ${killPid})...`);
      await new Promise((resolveStop) => {
        const tk = spawn('taskkill', ['/F', '/T', '/PID', String(killPid)], { windowsHide: true });
        // 同上：防 spawn 失败导致 stop() 永挂 + 未捕获 'error' 崩进程
        const done = () => { clearTimeout(guard); resolveStop(); };
        const guard = setTimeout(done, 15000);
        tk.on('error', (e) => { log.warn('taskkill 启动失败:', e.message); done(); });
        tk.on('close', done);
      });
    }

    await unlink(pidPath).catch(() => {});
    isRunning = false;
    pid = null;
    childProc = null;
    log.info('NapCat 进程已成功停止');
  }

  /**
   * 轮询 NapCat 登录状态：
   * 1. 若已登录自动写回 autoLoginAccount 到 webui.json（后续启动优先用它做快速登录）
   * 2. 启动后 webui 可达且未登录时，自动尝试一次快速登录（SetQuickLogin），
   *    复用发行版内持久化的 QQ 会话票据 —— 电脑重启后无需再手动扫码
   */
  function startLoginStatusPolling() {
    if (loginCheckTimer) clearInterval(loginCheckTimer);

    let quickLoginAttempted = false;
    let lastTarget = '';
    let client = null;
    let clientKey = '';

    loginCheckTimer = setInterval(async () => {
      if (!isRunning) return;
      try {
        const config = getConfig?.() || {};
        const napcatCfg = config.adapters?.onebot11?.napcatWebui || {};
        if (!napcatCfg.url || !napcatCfg.token) return;

        const base = napcatCfg.url.replace(/\/$/, '');
        // 复用 NapCatClient：自动 hashed/legacy 登录换 Credential（裸 token 会 401）
        const key = base + '|' + napcatCfg.token;
        if (!client || clientKey !== key) {
          client = new NapCatClient({ url: base, token: napcatCfg.token });
          clientKey = key;
        }

        // 该版本 NapCat 无 /api/Bot/GetLoginStatus（404），用 QQLogin/CheckLoginStatus
        const loginInfo = await client.CheckLoginStatus().catch(() => null);

        const isLogin = Boolean(loginInfo?.isLogin);
        // 登录态响应通常不含 uin：优先查当前登录账号（含手动切换后的新号），再兜底本次发起的账号
        let uin = loginInfo?.uin || '';
        if (isLogin && !uin) {
          const cur = await client.GetQQLoginInfo().catch(() => null);
          uin = cur?.uin || lastTarget;
        } else if (!uin) {
          uin = lastTarget;
        }

        if (isLogin && uin) {
          const mode = getMode();
          const configDir = mode === 'docker'
            ? join(getDockerDataDir(), 'config')
            : mode === 'wsl'
              ? join(getWslDataDir(), 'config')
              : join(getWindowsInstallDir(), 'napcat', 'config');
          const webuiPath = join(configDir, 'webui.json');
          if (existsSync(webuiPath)) {
            // JSON.parse 必须保护：文件被写坏时旧实现抛错并被外层空 catch 吞掉，
            // 结果是「首选账号回写永久静默失效、每次重启都要扫码」且日志里一行都没有。
            let webuiJson = null;
            try {
              webuiJson = JSON.parse(await readFile(webuiPath, 'utf8'));
            } catch (e) {
              log.warn(`webui.json 解析失败，跳过首选账号回写: ${e.message}`);
            }
            if (webuiJson) {
              // 写前重读并与最新内容合并：ensureConfigs 可能刚写过 host/port/token，
              // 若直接回写上面的旧快照会把那些字段冲掉（丢更新）。
              try {
                const latest = JSON.parse(await readFile(webuiPath, 'utf8'));
                if (String(latest.autoLoginAccount || '') !== String(uin)) {
                  latest.autoLoginAccount = String(uin);
                  await writeJsonAtomic(webuiPath, latest);
                  log.info(`检测到 QQ ${uin} 登录成功，已自动更新 autoLoginAccount 到 webui.json`);
                  // wsl 模式：把更新后的配置同步进发行版（下次启动生效）
                  if (mode === 'wsl') syncConfigsToDistro().catch(() => {});
                }
              } catch (e) {
                log.warn(`回写 autoLoginAccount 失败: ${e.message}`);
              }
            }
          }
        } else if (!quickLoginAttempted) {
          // 未登录：自动尝试一次快速登录（复用发行版内持久化会话票据，无需扫码）
          quickLoginAttempted = true;
          try {
            const list = (await client.GetQuickLoginList().catch(() => []))
              .map((q) => String(q.uin || '')).filter(Boolean);

            // 优先 autoLoginAccount（上次登录账号），其次列表第一个
            const mode = getMode();
            const configDir = mode === 'docker'
              ? join(getDockerDataDir(), 'config')
              : mode === 'wsl'
                ? join(getWslDataDir(), 'config')
                : join(getWindowsInstallDir(), 'napcat', 'config');
            let preferred = '';
            try {
              const webuiPath = join(configDir, 'webui.json');
              if (existsSync(webuiPath)) {
                preferred = String((JSON.parse(await readFile(webuiPath, 'utf8'))).autoLoginAccount || '');
              }
            } catch {}

            let target = list.includes(preferred) ? preferred : (list[0] || '');
            lastTarget = target;
            if (!target) {
              log.info('自动快速登录：NapCat 无可复用会话票据，等待扫码登录');
            } else {
              log.info(`自动快速登录：尝试 QQ ${target} ...`);
              await client.SetQuickLogin(target).catch(() => null);
              log.info(`已发起 QQ ${target} 快速登录（若票据过期则需扫码，面板会显示二维码）`);
            }
          } catch (e) {
            log.warn(`自动快速登录流程异常: ${e.message}`);
          }
        }
      } catch (e) {
        // 不要空 catch：整段 30s 轮询体（含 NapCatClient 调用与文件读写）任何异常都会被
        // 吞掉，表现为「登录态/首选账号回写静默失效」而日志里毫无线索。
        log.warn(`登录态轮询异常: ${e.message}`);
      }
    }, 30000);
  }

  /**
   * 获取 NapCat 状态
   */
  function status() {
    const mode = getMode();
    const config = getConfig?.() || {};

    if (mode === 'wsl') {
      const dataDir = getWslDataDir();
      const configExists = existsSync(join(dataDir, 'config', 'webui.json'));
      return {
        mode,
        installed: existsSync(join(dataDir, 'installed.marker')) || configExists,
        installing: isInstalling,
        running: false, // 异步刷新，见 refreshDockerState
        pid: null,
        containerName: WSL_DISTRO,
        dockerEngine: null,
        version: installedVersion || 'wsl-latest',
        lastError,
        progress: { ...progress },
        installDir: dataDir,
        wsPort: config.napcat?.wsPort || 3001,
        webuiPort: config.napcat?.webuiPort || 6099,
      };
    }

    if (mode === 'docker') {
      const dataDir = getDockerDataDir();
      const configExists = existsSync(join(dataDir, 'config', 'webui.json'));
      // 同步返回（异步 docker inspect 由调用方另行触发）；这里给出基于文件的快速状态。
      // 旧实现在此处起了一个 isDockerEngineReady() 的浮动 Promise 却不 await、结果丢弃
      // （每次 status() 白探一次 docker），已删除。
      return {
        mode,
        installed: configExists,
        installing: isInstalling,
        running: false, // 需异步刷新，见 refreshDockerState（调用方会覆盖）
        pid: null,
        containerName: CONTAINER_NAME,
        dockerEngine: null, // unknown（异步探测）
        version: installedVersion || 'docker-latest',
        lastError,
        progress: { ...progress },
        installDir: dataDir,
        wsPort: config.napcat?.wsPort || 3001,
        webuiPort: config.napcat?.webuiPort || 6099,
      };
    }

    const installDir = getWindowsInstallDir();
    const installed = checkNapCatInstalled(installDir);
    return {
      mode,
      installed,
      installing: isInstalling,
      running: isRunning,
      pid: isRunning ? pid : null,
      containerName: null,
      dockerEngine: null,
      version: installedVersion || config.napcat?.version || '',
      lastError,
      progress: { ...progress },
      installDir,
      wsPort: config.napcat?.wsPort || 3001,
      webuiPort: config.napcat?.webuiPort || 6099,
    };
  }

  /**
   * 异步刷新运行状态（供 /api/status 轮询调用，带 3s 缓存避免频繁探测）
   */
  let dockerStateCache = { at: 0, running: false, engine: false, exists: false };
  let wslStateCache = { at: 0, running: false, engine: true, exists: false };
  async function refreshDockerState() {
    const mode = getMode();
    if (mode === 'wsl') {
      if (Date.now() - wslStateCache.at < 3000) return wslStateCache;
      const exists = await wslDistroExists(WSL_DISTRO).catch(() => false);
      let running = false;
      if (exists && (await wslDistroRunning(WSL_DISTRO).catch(() => false))) {
        running = await wslNapcatAlive().catch(() => false);
      }
      wslStateCache = { at: Date.now(), running, engine: true, exists };
      return wslStateCache;
    }
    if (mode !== 'docker') return dockerStateCache;
    if (Date.now() - dockerStateCache.at < 3000) return dockerStateCache;

    const engine = await isDockerEngineReady().catch(() => false);
    let exists = false;
    let running = false;
    if (engine) {
      exists = await containerExists();
      running = exists && (await containerRunning());
    }
    dockerStateCache = { at: Date.now(), running, engine, exists };
    return dockerStateCache;
  }

  /**
   * 插件销毁（windows 模式杀进程；docker 容器保留由 docker 自行管理 —— 停止与否交由用户/autoStart）
   */
  function dispose() {
    log.info('正在销毁 NapCatProcessManager...');
    if (loginCheckTimer) { clearInterval(loginCheckTimer); loginCheckTimer = null; }
    // 必须一并清掉自动重启计时器并置 userStopped：否则插件已卸载，计时器到点仍会
    // start() 把 NapCat 重新拉起来（用户以为「关了还在跑」）。
    userStopped = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (resetCountTimer) { clearTimeout(resetCountTimer); resetCountTimer = null; }
    if (getMode() === 'windows') {
      stop().catch(() => {});
    }
  }

  return {
    install,
    start,
    stop,
    ensureConfigs,
    status,
    refreshDockerState,
    getWslIp: getWslVmIp,
    dispose,
  };
}
