// screen-watch 免打扰时段（dnd）测试
// 覆盖：inDndWindow 纯函数边界；poll 推送门控（时段内静默入档、结束后不积压补发、
//       补发队列冻结与唤醒、/桌面 手动要图不受限、status 投影）。
// 运行无需真实 Electron / OneBot —— 捕获进程走降级路径（electronPath 指向不存在文件），
// 适配器用 fake，时钟注入固定时刻；补发队列的 15s 重试延迟通过临时接管 Date.now 确定化。
// import 戳与 index.mjs 的 V 保持同步（?v=72）。
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inDndWindow, createScreenWatch } from '../lib/screen-watch.js?v=72';

const T = (h, m = 0) => new Date(`2026-09-06T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`);

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log(`  ✅ ${msg}`); }

console.log('\n=== inDndWindow 纯函数 ===');
{
  ok(inDndWindow(T(8, 59), '09:00', '17:00') === false, '日间窗口 08:59 未入段');
  ok(inDndWindow(T(9, 0), '09:00', '17:00') === true, '日间窗口 09:00 恰好入段');
  ok(inDndWindow(T(16, 59), '09:00', '17:00') === true, '日间窗口 16:59 仍在段内');
  ok(inDndWindow(T(17, 0), '09:00', '17:00') === false, '日间窗口 17:00 恰好出段');
  ok(inDndWindow(T(22, 59), '23:00', '08:00') === false, '跨零点 22:59 未入段');
  ok(inDndWindow(T(23, 0), '23:00', '08:00') === true, '跨零点 23:00 恰好入段');
  ok(inDndWindow(T(3, 0), '23:00', '08:00') === true, '跨零点 03:00 在段内（午夜后）');
  ok(inDndWindow(T(7, 59), '23:00', '08:00') === true, '跨零点 07:59 仍在段内');
  ok(inDndWindow(T(8, 0), '23:00', '08:00') === false, '跨零点 08:00 恰好出段');
  ok(inDndWindow(T(12, 0), '12:00', '12:00') === false, '起止相同视为关闭');
  ok(inDndWindow(T(12, 0), 'garbage', '13:00') === false, '非法格式视为关闭（宁可不静默）');
  ok(inDndWindow(T(12, 0), '', '') === false, '空串视为关闭');
}

console.log('\n=== 集成：poll 推送门控（时钟注入 + fake 适配器 + Date.now 接管）===');
const tmp = await mkdtemp(join(tmpdir(), 'sw-dnd-'));
const statePath = join(tmp, 'state.json');
const sent = [];
let failNext = false;
const fakeAdapter = {
  async sendImage(_target, filePath) {
    if (failNext) { failNext = false; return { ok: false, error: 'mock-fail' }; }
    sent.push(filePath.split(/[\\/]/).pop());
    return { ok: true };
  },
  async sendText() { return { ok: true }; },
  status: () => ({ state: 'connected' }),
};
const fakeGateway = { adapters: { get: (k) => (k === 'onebot11' ? fakeAdapter : null) } };
const fakeLog = { info() {}, warn() {}, error() {} };

let clockNow = T(23, 30); // 初始时刻：免打扰段内（23:00–08:00）
const watch = createScreenWatch({
  config: {
    desktopWatch: {
      enabled: true,
      electronPath: 'X:\\必然不存在\\electron.exe', // 捕获进程降级（本套件不测捕获）
      autoPush: true,
      pushTo: ['10000'],
      dnd: { enabled: true, start: '23:00', end: '08:00' },
    },
  },
  statePath,
  log: fakeLog,
  gateway: fakeGateway,
  now: () => clockNow,
});

const put = async (name) => writeFile(join(watch.outDir, name), Buffer.from(`png-bytes-${name}`));

// 接管 Date.now（补发队列 nextAt/重试到期判定用真实毫秒），结束恢复
const realDateNow = Date.now.bind(Date);
let fakeMs = realDateNow();
Date.now = () => fakeMs;

try {
  await watch.start();
  {
    const st = watch.status();
    ok(st.enabled === true, 'status().enabled 投影配置');
    ok(st.running === false, 'electron 缺失时捕获降级（running=false）');
    ok(st.inDnd === true && st.dnd.start === '23:00' && st.dnd.end === '08:00', 'status() 投影 dnd 配置与实时判定');
  }

  // —— 阶段 1：免打扰段内，两张新图 → 只入档，不推送
  await put('a.png'); await put('b.png');
  await watch.poll();
  ok(sent.length === 0, '免打扰段内新截图不推送');

  // —— 阶段 2：次日 08:30（段外），新图 c → 只推 c，夜里攒的 a/b 不积压补发
  clockNow = new Date('2026-09-07T08:30:00');
  await put('c.png');
  await watch.poll();
  ok(sent.length === 1 && sent[0] === 'c.png', '免打扰结束后只推最新一张（a/b 不积压补发）');

  // —— 阶段 3：中午 12:00 正常推送
  clockNow = new Date('2026-09-07T12:00:00');
  await put('d.png');
  await watch.poll();
  ok(sent.length === 2 && sent[1] === 'd.png', '段外正常推送');

  // —— 阶段 4：推送失败的进补发队列（nextAt = 当前 +15s）；再入免打扰段 →
  //          补发冻结（DND 分支先于 retryPending 返回），段内新图 f 只入档
  failNext = true;
  await put('e.png');
  await watch.poll(); // e 推送失败（模拟断连）→ 入补发队列
  ok(sent.length === 2, 'e 推送失败（模拟断连）→ 进补发队列');
  clockNow = new Date('2026-09-07T23:30:00'); // 回到免打扰段；时间前进 16s 让 e 的重试到期
  fakeMs += 16000;
  await put('f.png');
  await watch.poll(); // 补发到期也不发（冻结）+ f 入档
  ok(sent.length === 2, '免打扰段内补发队列冻结（e 重试已到期也不补发）');

  // —— 阶段 5：次日 08:30 段外 → 先补发 e，再推最新 g；f 永不推（免打扰期间入档）
  clockNow = new Date('2026-09-08T08:30:00');
  await put('g.png');
  await watch.poll();
  ok(sent.length === 4 && sent[2] === 'e.png' && sent[3] === 'g.png',
    `段结束后先补发失败的 e 再推最新 g（f 免打扰期间入档不推）— 实发 ${sent.join(', ')}`);

  // —— /桌面 手动要图不受免打扰限制：段内 currentShot 仍可取图
  clockNow = new Date('2026-09-08T23:30:00');
  const shot = await watch.currentShot('', 2000);
  ok(Boolean(shot) && shot.endsWith('g.png'), '免打扰段内 /桌面 手动要图不受限（currentShot 照常取图）');
} finally {
  Date.now = realDateNow;
  watch.stop();
}

console.log('\n=== requestShot：现拍现等（真实时钟，捕获进程不在）===');
{
  // 捕获进程不在（bogus electronPath）→ stdin 指令跳过，靠"请求后新落盘的文件"识别
  setTimeout(() => { put('h.png').catch(() => {}); }, 600);
  const t0 = Date.now();
  const fresh1 = await watch.requestShot(6000);
  ok(Boolean(fresh1) && fresh1.endsWith('h.png'), '请求之后新落盘的文件被识别（不吃上一周期的存货）');
  ok(Date.now() - t0 < 5000, '新文件出现即返回，不干等超时');
  // 无新文件 → 超时回落目录最新一张（尽力而为）
  const fresh2 = await watch.requestShot(400);
  ok(Boolean(fresh2) && fresh2.endsWith('h.png'), '捕获进程不在/无新文件时超时回落最新一张');
}

console.log(`\n=== screen-watch 免打扰测试全部通过（${passed} 项）===\n`);
