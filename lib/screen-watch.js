/**
 * @file lib/screen-watch.js
 * @description 桌面屏幕监控：用 Electron（desktopCapturer，非 Windows 原生工具）
 *              定时捕获全部屏幕 → OneBot11 sendImage 主动推送给 allowUsers →
 *              滚动保留最近 N 张。另供 /桌面 按需截图命令复用。
 *
 * 【上下文隔离契约（2026-09-06 用户要求，改动前必读）】
 * 本模块的推送（pushShot）与 /桌面 命令（core.handleDesktopShot）都是
 * 「纯发送」路径：只调 adapter.sendImage，绝不经过 task.agent / runTurn /
 * steer / PROFILE·soul 记忆层 / mediaStore 入库 —— 桌面截图属于工作监控内容，
 * 不进入机器人对话上下文，不参与自学习自进化，不影响正常对话。
 * 维护时不得在本模块中调用 gateway 的任何会话/记忆/媒体入库方法。
 *
 * 捕获进程：electron.exe desktop-capture.cjs <outDir> <intervalSec>
 *   - electron.exe 定位顺序：config.desktopWatch.electronPath →
 *     DSH 工作区 node_modules/electron/dist/electron.exe（开发态）→ 失败则降级禁用
 *   - 与 NapCat 的 wsl.exe 托管同风格：spawn 子进程、windowsHide、dispose 时杀树
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, stat, unlink, mkdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createBackoffScheduler } from './util.js';

/**
 * 捕获脚本（desktop-capture.cjs）的绝对路径。
 *
 * 必须用 `fileURLToPath`：`new URL(...).pathname` 不做百分号解码，安装路径含空格时
 * 会得到 `DSH%20Desktop` 伪路径，导致 `existsSync` 恒为 false、屏幕监视静默失效。
 * 单独导出以便测试锁定该行为（见 test/path-resolution-test.mjs）。
 * @returns {string} desktop-capture.cjs 的绝对路径
 */
export function resolveCaptureScript() {
  return fileURLToPath(new URL('./desktop-capture.cjs', import.meta.url));
}

/** 免打扰窗口判定（纯函数，供测试）：now 落在 [start, end) 内返回 true。
 *  start < end 为当日窗口；start > end 为跨零点窗口（如 23:00 → 08:00）；
 *  起止相同或格式非法视为关闭（宁可不静默，不可误静默）。 */
export function inDndWindow(now, start, end) {
  const parse = (s) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    return h * 60 + min;
  };
  const s = parse(start), e = parse(end);
  if (s === null || e === null || s === e) return false;
  const m = now.getHours() * 60 + now.getMinutes();
  return s < e ? (m >= s && m < e) : (m >= s || m < e);
}

const DEFAULTS = {
  enabled: false,
  intervalSec: 60,
  keepLast: 60,
  outDir: '',           // 留空 = <statePath 所在目录>/screen-shots
  electronPath: '',     // 留空 = 自动探测 DSH 工作区 electron
  autoPush: true,       // 模式A：定时自动推送（关闭后只捕获不推送，/桌面 手动要图仍可用）
  manualCommand: true,  // 模式B：/桌面 手动命令触发（关闭后命令回复"已停用"）
  // 推送目标：onebot11 allowUsers 全部私聊推送；可显式覆盖
  pushTo: [],           // [{ adapter: 'onebot11', type: 'private', id: '10001' }]
  /** 免打扰时段：时间段内不自动推送（截图照拍、滚动清理照做、/桌面 手动要图不受限；
   *  时段内新图只入档，结束后不积压补发；补发队列同样冻结到时段外） */
  dnd: {
    enabled: false,
    start: '23:00',     // HH:mm，可跨零点（如 23:00 → 08:00）
    end: '08:00',       // 与 start 相同视为关闭
  },
};

/** 探测 DSH Desktop 工作区的 electron.exe（默认开发态布局：~/Desktop/DSH） */
function findElectronExe() {
  const candidates = [
    process.env.BOT_GATEWAY_ELECTRON, // 显式环境变量
    process.env.DSH_WORKSPACE
      && join(process.env.DSH_WORKSPACE, 'node_modules', 'electron', 'dist', 'electron.exe'),
    join(homedir(), 'Desktop', 'DSH', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * 创建屏幕监控器
 * @param {object} opts
 * @param {object} opts.config - bot-gateway 插件配置（读 config.desktopWatch）
 * @param {string} opts.statePath - state.json 路径（推导默认输出目录）
 * @param {object} opts.log - logger
 * @param {object} opts.gateway - Gateway 实例（用 gateway.adapters 取适配器发送）
 * @param {() => Date} [opts.now] - 时钟注入（测试用，默认真实时间）
 */
export function createScreenWatch({ config, statePath, log, gateway, now: nowFn }) {
  const cfg = { ...DEFAULTS, ...(config?.desktopWatch || {}) };
  // dnd 局部合并：允许 settings 里只写部分字段（如仅 enabled）
  cfg.dnd = { ...DEFAULTS.dnd, ...(cfg.dnd || {}) };
  const clock = typeof nowFn === 'function' ? nowFn : () => new Date();
  /** 当前时刻是否处于免打扰时段 */
  const inDndNow = () => cfg.dnd.enabled === true && inDndWindow(clock(), cfg.dnd.start, cfg.dnd.end);
  const outDir = cfg.outDir ? resolve(cfg.outDir) : resolve(dirname(statePath), 'screen-shots');

  let captureProc = null;
  let captureRetry = null;     // 捕获子进程退出后的退避重启调度器（stop 时销毁，start 时重建）
  let captureStartedAt = 0;
  let watchTimer = null;
  let stopped = true;
  let lastSentFile = '';       // 已推送过的最新文件（防重）
  let baselineFiles = new Set(); // 启动基线快照：启动时已存在的全部文件（只推启动后新增的，防重挂把历史积压全补发刷屏）
  let sendBusy = false;
  let firstPushNote = '';      // 首次推送随图附言（只发一次）
  const pendingPush = new Map(); // 文件名 → { attempts, nextAt } 待补发队列（推送失败保证重试，保每分钟一张的频次）
  const MAX_ATTEMPTS = 5;      // 单张最多补发次数（超过说明通道长时间不可用，放弃该张）
  const RETRY_DELAY_MS = 15000; // 补发间隔

  function status() {
    return {
      enabled: cfg.enabled,
      running: !stopped && Boolean(captureProc),
      outDir,
      intervalSec: cfg.intervalSec,
      keepLast: cfg.keepLast,
      lastSentFile,
      autoPush: cfg.autoPush !== false,
      manualCommand: cfg.manualCommand !== false,
      dnd: { ...cfg.dnd },
      inDnd: inDndNow(),
    };
  }

  async function ensureDir() {
    if (!existsSync(outDir)) await mkdir(outDir, { recursive: true });
  }

  /** 按文件名（时间戳序）列出目录内全部 png */
  async function listShots() {
    try {
      const entries = await readdir(outDir, { withFileTypes: true });
      const files = [];
      for (const e of entries) {
        if (!e.isFile() || !/\.png$/i.test(e.name)) continue;
        files.push(e.name);
      }
      files.sort(); // 时间戳命名，字典序 = 时间序
      return files;
    } catch { return []; }
  }

  /** 滚动清理：只保留最近 keepLast 张 */
  async function prune() {
    const files = await listShots();
    if (files.length <= cfg.keepLast) return;
    const doomed = files.slice(0, files.length - cfg.keepLast);
    for (const f of doomed) {
      try { await unlink(join(outDir, f)); } catch { /* 占用中跳过下次再清 */ }
    }
    if (doomed.length) log.info(`[screen-watch] 滚动清理 ${doomed.length} 张旧截图`);
  }

  /** 启动 Electron 捕获子进程 */
  function startCapture() {
    const electronExe = cfg.electronPath || findElectronExe();
    if (!electronExe || !existsSync(electronExe)) {
      log.warn('[screen-watch] 未找到 electron.exe，桌面捕获降级禁用（可在 desktopWatch.electronPath 显式指定）');
      return false;
    }
    // 必须用 fileURLToPath：new URL(...).pathname 不做百分号解码，安装路径含空格时
    // 会得到 `DSH%20Desktop` 伪路径，导致此处 existsSync 恒为 false、屏幕监视静默失效。
    const captureScript = resolveCaptureScript();
    if (!existsSync(captureScript)) {
      log.warn(`[screen-watch] 捕获脚本缺失: ${captureScript}`);
      return false;
    }
    try {
      captureProc = spawn(electronExe, [captureScript, outDir, String(cfg.intervalSec)], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      captureStartedAt = Date.now();
      captureProc.stderr?.on('data', (d) => {
        const t = String(d || '').trim();
        if (t) log.warn(`[screen-watch][capture] ${t.slice(0, 300)}`);
      });
      captureProc.on('exit', (code) => {
        captureProc = null;
        if (stopped) return;
        // 存活够久说明是偶发退出：重置退避，快速恢复；秒退则按指数退避，避免死循环刷日志
        const upMs = Date.now() - captureStartedAt;
        if (upMs > 60000) captureRetry?.reset();
        log.warn(`[screen-watch] 捕获进程退出 (code=${code}，存活 ${Math.round(upMs / 1000)}s)，按退避策略重启`);
        captureRetry?.schedule();
      });
      log.info(`[screen-watch] 捕获进程已启动: pid=${captureProc.pid} interval=${cfg.intervalSec}s outDir=${outDir}`);
      return true;
    } catch (e) {
      log.error(`[screen-watch] 启动捕获进程失败: ${e.message}`);
      captureProc = null;
      return false;
    }
  }

  /** 推送目标列表：显式 pushTo 优先，否则 onebot11.allowUsers 全部私聊 */
  function pushTargets() {
    if (Array.isArray(cfg.pushTo) && cfg.pushTo.length > 0) {
      // 兼容两种写法：字符串（QQ 号）或 { adapter, type, id } 对象
      return cfg.pushTo
        .map((t) => (typeof t === 'string' ? { adapter: 'onebot11', type: 'private', id: String(t).trim() } : t))
        .filter((t) => t && t.id);
    }
    const ob = gateway?.adapters?.get?.('onebot11');
    const allow = ob?.deps?.config?.adapters?.onebot11?.allowUsers || [];
    return allow.map((id) => ({ adapter: 'onebot11', type: 'private', id: String(id) }));
  }

  /** 推送一张截图到所有目标；返回成功数 */
  async function pushShot(filePath, { note = '' } = {}) {
    const targets = pushTargets();
    if (targets.length === 0) {
      log.info('[screen-watch] 无推送目标（onebot11.allowUsers 为空且未配 desktopWatch.pushTo），只存不发');
      return 0;
    }
    log.info(`[screen-watch] 推送目标: ${targets.map((t) => `${t.adapter}/${t.id}`).join(', ')}，适配器就绪: ${targets.map((t) => {
      const inst = gateway?.adapters?.get?.(t.adapter);
      return `${t.id}=${inst ? (typeof inst.sendImage === 'function' ? 'sendImage✓' : 'sendImage✗') : 'adapter缺失'}`;
    }).join(', ')}`);
    let ok = 0;
    for (const t of targets) {
      const inst = gateway?.adapters?.get?.(t.adapter);
      if (!inst || typeof inst.sendImage !== 'function') continue;
      try {
        const res = await inst.sendImage({ type: t.type || 'private', id: t.id }, filePath);
        log.info(`[screen-watch] sendImage 返回 (${t.id}): ${JSON.stringify(res)?.slice(0, 120) || 'undefined'}`);
        if (res && res.ok !== false) {
          ok++;
        } else {
          log.warn(`[screen-watch] 推送失败 (${t.adapter} ${t.id}): ${res?.error || 'unknown'}`);
        }
      } catch (e) {
        log.warn(`[screen-watch] 推送异常 (${t.adapter} ${t.id}): ${e.message}`);
      }
    }
    if (ok > 0 && note) {
      // 附言（首张带说明，后续静默）
      for (const t of targets) {
        const inst = gateway?.adapters?.get?.(t.adapter);
        if (inst && typeof inst.sendText === 'function') {
          inst.sendText({ type: t.type || 'private', id: t.id }, note).catch(() => {});
        }
      }
    }
    return ok;
  }

  /** 等待 OneBot 连接就绪（WS 重连期间 pushTargets 仍在但 activeConn 为空，sendImage 会静默失败） */
  async function waitForConnection(timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ob = gateway?.adapters?.get?.('onebot11');
      const st = ob?.status?.();
      if (st?.state === 'connected') return true;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  /** 轮询：发现新截图 → 推送 → 清理；推送失败的进补发队列，保证每张都送达。
   *  autoPush=false（仅手动模式）时不推送只滚动清理，新图永远不进补发队列。
   *  免打扰时段（dnd）：一律不推送 —— 期间的新图直接入档（基线），
   *  结束后不积压补发；补发队列冻结到时段外继续。 */
  async function pollAndPush() {
    if (sendBusy || stopped) return;
    if (!cfg.autoPush) { await prune(); return; } // 仅手动模式：只保留最近 N 张，不推送
    if (inDndNow()) {
      // 免打扰：截图照拍、滚动清理照做，但整段静默。期间新图入基线（只存档），
      // 醒来后只推最新的，不把夜里攒的一口气砸给用户。
      const files = await listShots();
      let skipped = 0;
      for (const f of files) {
        if (!baselineFiles.has(f) && !pendingPush.has(f)) { baselineFiles.add(f); skipped++; }
      }
      if (skipped > 0) log.info(`[screen-watch] 免打扰时段（${cfg.dnd.start}–${cfg.dnd.end}），${skipped} 张新截图只存档不推送`);
      await prune();
      return;
    }
    sendBusy = true;
    const t0 = Date.now();
    try {
      // 1. 先补发之前失败的（按队列先进先出，每轮最多补 1 张防止刷屏）
      await retryPending();
      // 2. 连接未就绪时先等（重连中推送必失败，直接入队补发即可，不抢首发）
      const ob = gateway?.adapters?.get?.('onebot11');
      const st = ob?.status?.();
      if (st && st.state !== 'connected') {
        const ok2 = await waitForConnection(25000);
        if (!ok2) return; // 本轮放弃，新图会进队列/下轮基线外补发
      }
      // 3. 发现新截图 → 推送
      const files = await listShots();
      if (files.length === 0) return;
      // 未推送过的图（历史基线外的全部，含补发窗口期间积压的）逐张排队，
      // 保证断线/失败期间漏掉的图最终都送达（可能迟到，但一张不丢）
      const fresh = files.filter((f) => !baselineFiles.has(f) && !pendingPush.has(f));
      if (fresh.length === 0) return;
      log.info(`[screen-watch] 轮询发现 ${fresh.length} 张未推送截图，开始推送最新一张`);
      for (const f of fresh.slice(0, -1)) {
        // 更早的积压图直接进补发队列（本轮只首发最新一张，其余依次补发）
        pendingPush.set(f, { attempts: 0, nextAt: Date.now() + 1000 });
      }
      const newest = fresh[fresh.length - 1];
      lastSentFile = newest;
      const full = join(outDir, newest);
      // 等文件写完（Electron 写 PNG 原子性无保证，size 稳定再发）
      let size1 = 0, size2 = 0;
      try { size1 = (await stat(full)).size; await new Promise((r) => setTimeout(r, 300)); size2 = (await stat(full)).size; } catch { return; }
      if (size1 <= 0 || size1 !== size2) return;
      const okCount = await pushShot(full, { note: firstPushNote });
      if (okCount > 0) {
        baselineFiles.add(newest); // 推送成功入基线：防下轮重复推
        log.info(`[screen-watch] 已推送截图 ${newest} → ${okCount} 个目标`);
        firstPushNote = '';
      } else {
        // 全部目标都失败 → 进补发队列（15 秒后再试，最多 5 次）
        pendingPush.set(newest, { attempts: 1, nextAt: Date.now() + RETRY_DELAY_MS });
        log.warn(`[screen-watch] 推送失败，已入补发队列 (${newest}，待重试 1/${MAX_ATTEMPTS})`);
      }
      await prune();
    } catch (e) {
      log.warn(`[screen-watch] 轮询异常: ${e.message}`);
    } finally {
      sendBusy = false;
      const dt = Date.now() - t0;
      if (dt > 30000) log.warn(`[screen-watch] 本轮轮询耗时 ${dt}ms（>30s，可能存在发送挂起）`);
    }
  }

  /** 补发队列处理：到期的一条重推；成功出队，失败计次，超限放弃 */
  async function retryPending() {
    if (pendingPush.size === 0) return;
    const now = Date.now();
    for (const [name, entry] of pendingPush) {
      if (entry.nextAt > now) continue;
      if (entry.attempts === 0) {
        // 从未真正推过（积压入队）→ 直接首推
        const full = join(outDir, name);
        let s = 0;
        try { s = (await stat(full)).size; } catch { /* 文件已被清理 */ }
        if (s <= 0) { pendingPush.delete(name); continue; }
        const okCount = await pushShot(full);
        if (okCount > 0) {
          pendingPush.delete(name);
          baselineFiles.add(name); // 补发成功入基线：防再入 fresh
          log.info(`[screen-watch] 积压补发成功 ${name} → ${okCount} 个目标`);
        } else {
          entry.attempts = 1;
          entry.nextAt = Date.now() + RETRY_DELAY_MS;
          log.warn(`[screen-watch] 积压图推送失败 ${name}，进入重试（1/${MAX_ATTEMPTS}）`);
        }
        return;
      }
      const full = join(outDir, name);
      let s = 0;
      try { s = (await stat(full)).size; } catch { /* 文件已被清理 */ }
      if (s <= 0) { pendingPush.delete(name); continue; }
      const okCount = await pushShot(full);
      if (okCount > 0) {
        pendingPush.delete(name);
        baselineFiles.add(name); // 补发成功入基线：防再入 fresh
        log.info(`[screen-watch] 补发成功 ${name} → ${okCount} 个目标（第 ${entry.attempts} 次尝试）`);
      } else if (entry.attempts >= MAX_ATTEMPTS) {
        pendingPush.delete(name);
        baselineFiles.add(name); // 放弃入基线：不再重试
        log.warn(`[screen-watch] 补发 ${MAX_ATTEMPTS} 次仍失败，放弃 ${name}`);
      } else {
        entry.attempts += 1;
        entry.nextAt = Date.now() + RETRY_DELAY_MS;
        log.warn(`[screen-watch] 补发失败 ${name}（${entry.attempts}/${MAX_ATTEMPTS}），继续排队`);
      }
      return; // 每轮只处理一条，避免与新增截图推送叠加刷屏
    }
  }

  /** 取一张"当前"截图：等捕获进程产出比 sinceName 更新的文件，超时回落最新一张 */
  async function currentShot(sinceName = '', timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const files = await listShots();
      const newest = files[files.length - 1];
      if (newest && newest !== sinceName) {
        const full = join(outDir, newest);
        try {
          const s1 = (await stat(full)).size;
          await new Promise((r) => setTimeout(r, 300));
          const s2 = (await stat(full)).size;
          if (s1 > 0 && s1 === s2) return full;
        } catch { /* 继续等 */ }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // 超时回落：目录里有历史图就用最新一张
    const files = await listShots();
    return files.length > 0 ? join(outDir, files[files.length - 1]) : null;
  }

  /** 现拍一张（/桌面 按需命令）：向捕获进程发 shot 指令，等"请求之后新落盘"的文件。
   *  不吃上一周期的存货 —— 文件名时序即拍摄时序；返回第一个新文件（多屏时为主屏）。
   *  锁屏时捕获端落盘 <ts>-L.png（应用实时画面），调用方据文件名识别。
   *  捕获进程不在/超时 → 回落目录最新一张（尽力而为）。 */
  async function requestShot(timeoutMs = 25000) {
    const before = new Set(await listShots());
    if (captureProc?.stdin?.writable) {
      try { captureProc.stdin.write('shot\n'); } catch { /* 进程刚退出 */ }
    }
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const files = await listShots();
      const fresh = files.filter((f) => !before.has(f));
      if (fresh.length > 0) {
        const pick = fresh[0]; // 排序第一个 = 该时刻的主屏（-screen1）；锁屏时是唯一的 -L
        const full = join(outDir, pick);
        try {
          const s1 = (await stat(full)).size;
          await new Promise((r) => setTimeout(r, 300));
          const s2 = (await stat(full)).size;
          if (s1 > 0 && s1 === s2) return full;
        } catch { /* 继续等 */ }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    // 超时回落：目录里有历史图就用最新一张
    const files = await listShots();
    return files.length > 0 ? join(outDir, files[files.length - 1]) : null;
  }

  async function start() {
    if (!cfg.enabled || stopped === false) return;
    stopped = false;
    // 捕获子进程退出后的重启策略：与各适配器重连共用同一退避实现。
    // 旧实现是固定 5 秒无限重试——遇到永久性失败（输出目录不可写 / 无显示器 /
    // electron 版本不兼容）会形成「崩溃→5s→重启」死循环，日志刷屏且持续空耗 CPU。
    captureRetry = createBackoffScheduler({
      minDelay: 5000,
      maxDelay: 60000,
      factor: 2,
      onRetry: () => { if (!stopped) startCapture(); },
    });
    await ensureDir();
    // 基线：启动时已存在的全部图都不推（防重启/重挂把历史积压整批补发刷屏），只推之后新增的
    const files = await listShots();
    baselineFiles = new Set(files);
    log.info(`[screen-watch] 启动基线: ${files.length} 张已有截图不推送`);
    lastSentFile = files.length > 0 ? files[files.length - 1] : '';
    const ok = startCapture();
    if (ok) {
      // 首张说明：让用户知道监控已开 + 怎么停
      firstPushNote = '🖥️ 桌面监控已开启：每 ' + cfg.intervalSec + ' 秒自动发一张桌面截图（最近 ' + cfg.keepLast + ' 张滚动保留）'
        + (cfg.dnd.enabled ? `；${cfg.dnd.start}–${cfg.dnd.end} 免打扰时段不自动推送` : '')
        + '。发 /桌面 可随时要一张，管理员可在看板设置里关闭。';
      watchTimer = setInterval(() => { pollAndPush().catch(() => {}); }, 10000);
      if (typeof watchTimer.unref === 'function') watchTimer.unref();
    }
  }

  function stop() {
    stopped = true;
    captureRetry?.stop();
    captureRetry = null;
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
    if (captureProc) {
      try {
        // stdin 发 exit 优雅退出，1 秒后兜底杀树
        try { captureProc.stdin?.write('exit\n'); } catch {}
        const p = captureProc;
        const killer = setTimeout(() => {
          try {
            if (p && p.exitCode === null) {
              const tk = spawn('taskkill', ['/F', '/T', '/PID', String(p.pid)], { windowsHide: true, stdio: 'ignore' });
              // spawn 失败只发 'error'：不监听会变成未捕获异常（try/catch 抓不到异步事件）
              tk.on('error', (e) => log.warn(`[screen-watch] taskkill 启动失败: ${e.message}`));
            }
          } catch {}
        }, 1000);
        // 不因这 1 秒兜底计时器拖住事件循环（与 watchTimer 一致）
        if (typeof killer.unref === 'function') killer.unref();
      } catch {}
      captureProc = null;
    }
    log.info('[screen-watch] 已停止');
  }

  return { start, stop, status, currentShot, requestShot, outDir, poll: pollAndPush };
}
