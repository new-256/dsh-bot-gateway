/**
 * @file test/wsl-console-acceptance.mjs
 * @description NapCat WSL 会话「无 conhost 宿主、CPU 归零」验收脚本（真机、破坏性、需显式启用）。
 *
 * 背景：v0.3.9-beta 用 `conhost.exe --headless wsl.exe` 托管会话，conhost 成为控制台唯一出口，
 * CPU 随输出量线性上涨（静默 0% / 灌流最高 32.4% / 生产常驻 19%~37% 单核，均值 0.27 核）。
 * 修复后改为直接 spawn wsl.exe（windowsHide + detached + stdio:ignore），并把入口输出
 * 重定向到发行版内轮转日志。本脚本按**生产同一套参数**重启会话并实测验收。
 *
 * 验收判据（任一不满足即失败）：
 *   1. 全机不存在承载本 distro 的 conhost.exe（数量必须为 0）；
 *   2. 托管 wsl.exe 在观测窗口内 CPU 增量 < 2% 单核；
 *   3. NapCat 进程（qq）存活、3001/6099 端口在监听；
 *   4. 入口日志文件存在且在增长（重定向生效）。
 *
 * 它会 `wsl --terminate napcat-dsh`（QQ 机器人短暂掉线后自动拉起），必须显式带 --yes。
 *
 * 用法：
 *   node test/wsl-console-acceptance.mjs            # dry-run，只打印将要做什么
 *   node test/wsl-console-acceptance.mjs --yes      # 真跑（默认观测 40s）
 *   node test/wsl-console-acceptance.mjs --yes --measure 60
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildWslEntryCommand } from '../lib/napcat-process.js';

const DISTRO = 'napcat-dsh';
const WSL_ENV = { ...process.env, WSL_UTF8: '1' };
const argv = process.argv.slice(2);
const CONFIRMED = argv.includes('--yes');
const measureSec = Number(argv[argv.indexOf('--measure') + 1]) > 0
  ? Number(argv[argv.indexOf('--measure') + 1])
  : 40;

// `wsl --list --running` 在无运行发行版时退出码为 -1，故统一用 spawnSync 只取 stdout
const wsl = (args) => {
  const r = spawnSync('wsl.exe', args, { encoding: 'utf8', env: WSL_ENV, timeout: 120000 });
  return String(r.stdout || '').replace(/\u0000/g, '');
};

const ps = (cmd) => String(
  spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 30000 }).stdout || ''
).trim();

/** 只统计命令行里带本 distro 的 conhost，避免误伤其它会话 */
const napcatConhosts = () => {
  const raw = ps("Get-CimInstance Win32_Process -Filter \"Name='conhost.exe'\" | Where-Object { $_.CommandLine -match 'napcat-dsh' } | Select-Object -ExpandProperty ProcessId");
  return raw ? raw.split(/\r?\n/).map((s) => Number(s.trim())).filter(Boolean) : [];
};

const cpuOf = (pid) => {
  const raw = ps(`(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).CPU`);
  return raw ? Number(raw) : null;
};

const napcatAlive = () => wsl(['-d', DISTRO, '-u', 'root', '--', 'bash', '-c',
  'pgrep -x qq >/dev/null && pgrep -f "[e]ntrypoint.sh" >/dev/null && echo Y || echo N']).trim() === 'Y';

console.log(`[pre] distro=${DISTRO} 观测窗口=${measureSec}s 确认=${CONFIRMED}`);

if (!CONFIRMED) {
  console.log('[dry-run] 未带 --yes。将执行：');
  console.log(`  1) wsl.exe --terminate ${DISTRO} 并等它真正停止`);
  console.log(`  2) spawn('wsl.exe', ['-d','${DISTRO}','-u','root','--','bash','-c', <buildWslEntryCommand()>], {detached,stdio:ignore,windowsHide})`);
  console.log(`  3) 等 NapCat 起来，观测 wsl.exe CPU ${measureSec}s，要求 conhost=0 且 CPU<2% 单核`);
  process.exit(0);
}

// 1) 终止并等发行版真正停止（terminate 是异步的，紧接着启动会和关机流程竞争）
console.log(`[1] wsl.exe --terminate ${DISTRO}`);
try { wsl(['--terminate', DISTRO]); } catch { /* 忽略 */ }
let stopped = false;
for (let i = 0; i < 40; i++) {
  await sleep(1000);
  const running = wsl(['--list', '--running']).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!running.includes(DISTRO)) { stopped = true; console.log(`[1] 已停止（${i + 1}s）`); break; }
}
if (!stopped) { console.error('[1] ❌ 40s 内未停止'); process.exit(1); }

// 2) 生产同款启动
const cmd = buildWslEntryCommand("'/app'", "'bash' 'entrypoint.sh'");
console.log(`[2] 入口命令: ${cmd}`);
const holder = spawn('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', cmd], {
  detached: true, stdio: 'ignore', windowsHide: true, env: WSL_ENV,
});
holder.unref();
console.log(`[2] 托管 wsl.exe pid=${holder.pid}`);

// 3) 等 NapCat 就绪（holder 死亡 = 会话没常驻，立刻失败）
let up = false;
for (let i = 0; i < 60; i++) {
  await sleep(2000);
  if (cpuOf(holder.pid) === null) {
    console.error(`[3] ❌ 托管 wsl.exe(${holder.pid}) 在 ${(i + 1) * 2}s 内退出`);
    process.exit(1);
  }
  if (napcatAlive()) { up = true; console.log(`[3] NapCat 就绪（${(i + 1) * 2}s）`); break; }
}
if (!up) { console.error('[3] ❌ 120s 内 NapCat 未就绪'); process.exit(1); }
await sleep(5000);

// 4) conhost 必须为 0
const conhosts = napcatConhosts();
console.log(`[4] 承载本 distro 的 conhost: ${conhosts.length ? conhosts.join(',') : '(0 个 ✅)'}`);

// 5) CPU 观测
const c0 = cpuOf(holder.pid);
const log0 = wsl(['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'stat -c%s /var/log/napcat/console.log 2>/dev/null || echo 0']).trim();
await sleep(measureSec * 1000);
const c1 = cpuOf(holder.pid);
const conhosts2 = napcatConhosts();
if (c0 === null || c1 === null) { console.error('[5] ❌ 读不到托管进程 CPU'); process.exit(1); }
const corePct = ((c1 - c0) / measureSec) * 100;
console.log(`[5] wsl.exe CPU: ${c0.toFixed(2)}s → ${c1.toFixed(2)}s / ${measureSec}s = ${corePct.toFixed(2)}% 单核`);

// 6) 日志重定向生效
const log1 = wsl(['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'stat -c%s /var/log/napcat/console.log 2>/dev/null || echo 0']).trim();
console.log(`[6] /var/log/napcat/console.log: ${log0} → ${log1} 字节`);

// 7) 端口
const portsRaw = ps("Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 3001,6099 } | ForEach-Object { \"$($_.LocalAddress):$($_.LocalPort)\" }").replace(/\r/g, '');
console.log(`[7] 监听端口(3001/6099): ${portsRaw || '(无)'}`);

const pass = conhosts.length === 0 && conhosts2.length === 0 && corePct < 2
  && num(log1) > num(log0) && /:3001/.test(portsRaw) && /:6099/.test(portsRaw);
console.log(`\n${pass ? '✅ 验收通过' : '❌ 验收失败'}：conhost=${conhosts2.length} 个，wsl.exe ${corePct.toFixed(2)}% 单核，日志 ${log0}→${log1} 字节，端口 ${portsRaw || '无'}`);
process.exit(pass ? 0 : 1);

function num(v) { return Number(String(v).trim()) || 0; }
