/**
 * @file test/wsl-holder-probe.mjs
 * @description 诊断脚本：对比两种入口命令在 `conhost.exe --headless` 宿主下的存活情况。
 *
 * 现象：改成「入口输出重定向到日志」后，由 conhost --headless 拉起的新会话 2s 内退出，
 * 而原始命令（`cd '/app' && exec 'bash' 'entrypoint.sh'`）在 v0.3.9-beta 下能常驻 20 分钟。
 * 本脚本用**带管道**的方式（验收脚本用 stdio:'ignore'，看不到任何输出）分别拉起两种命令，
 * 打印 conhost / wsl.exe 的输出与退出码，用于定位是「命令本身失败」还是「conhost 宿主问题」。
 *
 * 用法：node test/wsl-holder-probe.mjs [A|B]
 *   A = 原始命令（无重定向）
 *   B = 新命令（buildWslEntryCommand 生成，带轮转日志）
 */

import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildWslEntryCommand } from '../lib/napcat-process.js';

const DISTRO = 'napcat-dsh';
const ENV = { ...process.env, WSL_UTF8: '1' };
const variant = (process.argv[2] || 'A').toUpperCase();

const CWD = "'/app'";
const ENTRY = "'bash' 'entrypoint.sh'";
// D = 不经 conhost，直接用 CREATE_NO_WINDOW 拉起 wsl.exe（Node windowsHide）
const cmd = variant === 'B'
  ? buildWslEntryCommand(CWD, ENTRY)
  : variant === 'C'
    // 变体 C：无引号、无 $ 变量的重定向写法 —— 用于验证「是命令内容问题还是 conhost 传参问题」
    ? `cd ${CWD} && exec ${ENTRY} >> /var/log/napcat/console.log 2>&1`
    : `cd ${CWD} && exec ${ENTRY}`;

if (variant === 'E') {
  // E = 生产同款直连 spawn（无 conhost）+ 重定向命令，但用管道抓输出以看清失败原因
  const ecmd = buildWslEntryCommand("'/app'", "'bash' 'entrypoint.sh'");
  console.log(`[probe] E cmd=${ecmd}`);
  const direct = spawn('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', ecmd], {
    env: ENV, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  console.log(`[probe] wsl.exe pid=${direct.pid}`);
  direct.stdout.on('data', (d) => process.stdout.write(`[E-out] ${d}`));
  direct.stderr.on('data', (d) => process.stdout.write(`[E-err] ${d}`));
  direct.on('exit', (c, s) => console.log(`[probe] E child exited code=${c} sig=${s}`));
  await sleep(8000);
  console.log('[probe] E 结束');
  process.exit(0);
}

if (variant === 'D') {
  console.log(`[probe] variant=D（无 conhost 宿主，直接 spawn wsl.exe + windowsHide）`);
  const direct = spawn('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', cmd], {
    env: ENV,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  direct.unref();
  console.log(`[probe] wsl.exe pid=${direct.pid}`);
  for (let i = 1; i <= 10; i++) {
    await sleep(2000);
    const st = spawnSync('powershell.exe', ['-NoProfile', '-Command', [
      `$c = Get-CimInstance Win32_Process -Filter "Name='conhost.exe'" | Where-Object { $_.CommandLine -match 'napcat-dsh' } | ForEach-Object { "$($_.ProcessId):$([math]::Round((Get-Process -Id $_.ProcessId).CPU,1))s" }`,
      `$w = Get-Process -Id ${direct.pid} -ErrorAction SilentlyContinue`,
      `$q = (wsl.exe -d ${DISTRO} -u root -- bash -c 'pgrep -x qq >/dev/null && echo QQ || echo no-QQ' 2>$null) -join ''`,
      `"t=${i * 2}s wslAlive=" + [bool]$w + " qq=" + ($q -replace '\\0','' -replace '\\r?\\n','') + " conhosts=" + (($c) -join ' | ')`,
    ].join('; ')], { encoding: 'utf8', timeout: 30000 });
    console.log(`[D] ${String(st.stdout || '').trim()}`);
  }
  console.log('[probe] D 结束（进程保持运行）');
  process.exit(0);
}

console.log(`[probe] variant=${variant}`);
console.log(`[probe] cmd=${cmd}`);

const ps = spawn('conhost.exe', ['--headless', 'wsl.exe', '-d', DISTRO, '-u', 'root', '--', 'bash', '-c', cmd], {
  env: ENV,
  stdio: ['ignore', 'pipe', 'pipe'],
});
console.log(`[probe] conhost pid=${ps.pid}`);

ps.stdout.on('data', (d) => process.stdout.write(`[conhost-out] ${d}`));
ps.stderr.on('data', (d) => process.stdout.write(`[conhost-err] ${d}`));
ps.on('exit', (code, sig) => console.log(`[probe] conhost exited code=${code} sig=${sig}`));

for (let i = 1; i <= 8; i++) {
  await sleep(1000);
  const st = spawnSync('powershell.exe', ['-NoProfile', '-Command', [
    `$c = Get-Process -Id ${ps.pid} -ErrorAction SilentlyContinue`,
    `$w = (Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" | Where-Object { $_.ParentProcessId -eq ${ps.pid} } | Select-Object -ExpandProperty ProcessId) -join ','`,
    `$d = (wsl.exe --list --running 2>$null) -join ';'`,
    `"conhost=" + [bool]$c + " wslChild=" + ($(if($w){$w}else{'(none)'})) + " distro=" + ($d -replace '\\0','' -replace '\\r?\\n',' ')`,
  ].join('; ')], { encoding: 'utf8', timeout: 20000 });
  console.log(`[t=${i}s] ${String(st.stdout || '').trim()}`);
  if (!ps.pid) break;
}

console.log('[probe] 结束：进程保持运行（本脚本不 kill），请手工检查后用 wsl --terminate 回收');
