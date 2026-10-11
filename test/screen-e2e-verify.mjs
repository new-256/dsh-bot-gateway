/**
 * 端到端验证屏幕监视：用插件真实的 resolveCaptureScript() + 真实 electron.exe
 * 拉起捕获子进程，确认能落盘 PNG（验证 %20 路径 Bug 已修复）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveCaptureScript } from '../lib/screen-watch.js';

const script = resolveCaptureScript();
const electron = join(process.env.HOME || process.env.USERPROFILE, 'Desktop', 'DSH', 'node_modules', 'electron', 'dist', 'electron.exe');
const outDir = join(tmpdir(), 'gw-screen-e2e');

console.log('捕获脚本      :', script);
console.log('  存在?       :', existsSync(script));
console.log('  含 %20 伪路径:', script.includes('%20'));
console.log('electron.exe  :', electron);
console.log('  存在?       :', existsSync(electron));
console.log('输出目录      :', outDir);
console.log('');

if (!existsSync(script) || !existsSync(electron)) {
  console.error('❌ 前置条件不满足，无法执行 E2E');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

console.log('拉起捕获进程（间隔 5 秒，最多等 45 秒）…');
const proc = spawn(electron, [script, outDir, '5'], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
let stderr = '';
proc.stderr.on('data', (d) => { stderr += d.toString(); });

const deadline = Date.now() + 45000;
let pngs = [];
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  pngs = existsSync(outDir) ? readdirSync(outDir).filter((f) => f.endsWith('.png')) : [];
  if (pngs.length > 0) break;
}

try { proc.stdin.write('exit\n'); } catch {}
setTimeout(() => { try { proc.kill(); } catch {} }, 1500);

console.log('');
console.log('--- 子进程 stderr（前 600 字）---');
console.log(stderr.slice(0, 600) || '(空)');
console.log('');
if (pngs.length > 0) {
  for (const f of pngs) {
    const st = statSync(join(outDir, f));
    console.log(`✅ 产出截图: ${f}  (${(st.size / 1024).toFixed(1)} KB)`);
  }
  console.log('\n✅ 屏幕监视端到端验证通过（%20 路径 Bug 已修复）');
  process.exit(0);
} else {
  console.error('❌ 未产出任何截图——屏幕监视仍不可用');
  process.exit(1);
}
