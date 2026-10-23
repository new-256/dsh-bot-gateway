/**
 * @file test/wsl-console-redirect-test.mjs
 * @description 锁定 WSL 会话启动方式的两条不变量：
 *   A. 入口输出必须重定向到发行版内轮转日志（可查 + 不刷控制台）；
 *   B. 托管进程必须是直接 spawn 的 wsl.exe，**不得再用 conhost.exe --headless 当宿主**。
 *
 * 背景（真实缺陷，v0.3.9-beta 实测于 2026-10-23）：
 * 旧实现 `spawn('conhost.exe', ['--headless','wsl.exe', …], { detached:true, stdio:'ignore' })`
 * 把 conhost 变成该会话控制台的唯一出口 —— WSL 入口 pty 的每一条输出都被格式化进
 * 控制台屏幕缓冲区，CPU 随输出量线性上涨。控制实验（同一机器、同一 distro）：
 *   · 静默会话：conhost 30s 内 CPU 增量 0.0000s（0%）
 *   · 灌流会话：最高 32.4% 单核，输出一停立即回落到 0.0000s
 * 生产实测该 conhost 常驻 19%~37% 单核（26.4 分钟累计 431s，均值 0.27 核），
 * 且 detached 后父进程退出仍在烧。改成直接 spawn wsl.exe + windowsHide 后：
 * 无 conhost、MainWindowHandle=0、常驻 6.3 MB、20s 窗口 CPU 0.000s。
 *
 * 另：命令里禁止出现双引号 —— 曾因宿主重解析命令行导致命令在第一个 `"` 处被截断
 * （现象：目录建了、日志没建、wsl.exe 秒退）。
 *
 * 可选集成校验：DSH_TEST_WSL=1 且存在 napcat-dsh 发行版时，用发行版内 `bash -n` 校验命令语法。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { buildWslEntryCommand } from '../lib/napcat-process.js';

const SRC = readFileSync(new URL('../lib/napcat-process.js', import.meta.url), 'utf8');
let failures = 0;

function assert(cond, msg) {
  if (!cond) {
    console.error(`  ❌ 断言失败: ${msg}`);
    failures++;
    throw new Error(`Assertion failed: ${msg}`);
  }
  console.log(`  ✅ ${msg}`);
}

function has(haystack, needle, msg) {
  assert(haystack.includes(needle), `${msg}（应包含 ${JSON.stringify(needle)}）`);
}

const CWD = "'/app'";
const ENTRY = "'bash' 'entrypoint.sh'";

console.log('[1] 入口命令：目录 + 轮转 + 重定向');
{
  const cmd = buildWslEntryCommand(CWD, ENTRY);
  has(cmd, 'mkdir -p /var/log/napcat', '创建日志目录');
  has(cmd, 'find /var/log/napcat -maxdepth 1 -name console.log -size +8388608c -exec mv -f {} {}.1 \\;', '按字节数轮转（不依赖 $ 变量）');
  has(cmd, `cd ${CWD} && exec ${ENTRY}`, '保留 cd + exec 启动语义（进程生命周期 = NapCat 生命周期）');
  has(cmd, '>>/var/log/napcat/console.log 2>&1', 'stdout 与 stderr 同时重定向（不再进控制台）');
  assert(cmd.trimEnd().endsWith('>>/var/log/napcat/console.log 2>&1'), '重定向必须是命令最后一段');
  assert(!cmd.includes('"'), '命令中不得出现双引号（宿主重解析会截断命令）');
  assert(!cmd.includes('$'), '命令中不得出现 $（wsl.exe→bash 边界会提前一轮展开）');
}

console.log('[2] 可注入：自定义日志路径与轮转上限');
{
  const cmd = buildWslEntryCommand(CWD, ENTRY, { logPath: '/tmp/dsh-x/console.log', maxBytes: 4096 });
  has(cmd, 'mkdir -p /tmp/dsh-x', '目录由 logPath 推导');
  has(cmd, '-name console.log -size +4096c', '文件名与轮转上限来自参数');
  has(cmd, '>>/tmp/dsh-x/console.log 2>&1', '自定义日志路径生效');
}

console.log('[3] 非法参数必须显式抛错（禁止静默降级）');
{
  for (const bad of [0, -1, Number.NaN, 'abc']) {
    let threw = false;
    try { buildWslEntryCommand(CWD, ENTRY, { maxBytes: bad }); } catch { threw = true; }
    assert(threw, `maxBytes=${String(bad)} 抛出异常`);
  }
  for (const badPath of ['/var/log/my napcat/console.log', '/var/log/x";rm -rf/.log', '/tmp/x;y.log']) {
    let threw = false;
    try { buildWslEntryCommand(CWD, ENTRY, { logPath: badPath }); } catch { threw = true; }
    assert(threw, `logPath=${JSON.stringify(badPath)} 抛出异常（含空格/引号/分号）`);
  }
}

console.log('[4] 转义后的 cwd/entry 原样传递');
{
  const cmd = buildWslEntryCommand("'/app dir'", "'/usr/bin/env' 'node' 'a b.js'");
  has(cmd, "cd '/app dir' && exec", '含空格的 cwd 原样保留单引号');
  has(cmd, "'/usr/bin/env' 'node' 'a b.js'", '含空格的入口参数原样保留');
}

console.log('[5] 静态守卫：托管进程不得再用 conhost --headless');
{
  assert(!/spawn\(\s*['"]conhost\.exe['"]/.test(SRC), 'napcat-process.js 里不再 spawn conhost.exe');
  assert(!/'--headless'/.test(SRC), 'napcat-process.js 里不再出现 --headless');
  assert(/spawn\(\s*'wsl\.exe'/.test(SRC), '直接 spawn wsl.exe');
  assert(/detached:\s*true/.test(SRC), 'wsl.exe 以 detached 启动（父进程退出后继续存活）');
  assert(/windowsHide:\s*true/.test(SRC), 'windowsHide:true（CREATE_NO_WINDOW，不弹窗也不建控制台宿主）');
  assert(/stdio:\s*'ignore'/.test(SRC), 'stdio:ignore（不占用父进程管道）');
}

if (process.env.DSH_TEST_WSL === '1') {
  console.log('[6] 集成校验：发行版内 bash -n 语法检查');
  try {
    // wsl.exe 列表命令默认输出 UTF-16LE，必须 WSL_UTF8=1 且去掉残留 NUL
    const raw = execFileSync('wsl.exe', ['--list', '--quiet'], {
      encoding: 'utf8', timeout: 20000, env: { ...process.env, WSL_UTF8: '1' },
    });
    const distros = raw.replace(/\u0000/g, '');
    assert(distros.split(/\r?\n/).some((l) => l.trim() === 'napcat-dsh'), 'napcat-dsh 发行版存在');
    const cmd = buildWslEntryCommand(CWD, ENTRY, { logPath: '/tmp/dsh-syntax-check.log' });
    execFileSync('wsl.exe', ['-d', 'napcat-dsh', '-u', 'root', '--', 'bash', '-n', '-c', cmd], { timeout: 30000 });
    console.log('  ✅ 生成的命令通过 bash -n 语法检查');
  } catch (e) {
    console.error(`  ❌ 集成校验失败: ${e.message}`);
    failures++;
  }
} else {
  console.log('[6] 集成校验已跳过（DSH_TEST_WSL=1 可启用）');
}

if (failures > 0) {
  console.error(`\n❌ wsl-console-redirect-test 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ wsl-console-redirect-test 全部通过');
