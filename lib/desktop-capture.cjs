'use strict';
// 桌面截图捕获器（Electron 主进程，独立进程运行）
// 用法：electron.exe desktop-capture.cjs <输出目录> [间隔秒]
// 每隔 interval 秒用 desktopCapturer 捕获全部屏幕，按时间戳写入输出目录。
//
// stdin 指令（每行一条，大小写不敏感）：
//   exit / quit —— 优雅退出
//   shot        —— 立即拍一张（/桌面 按需命令用，不吃上一周期的存货）
//
// 锁屏处理（用户要求：锁屏时截的图不能是锁屏，应是桌面应用的实时运行情况）：
//   - powerMonitor 跟踪 lock-screen / unlock-screen；
//   - 屏幕源全黑/为空同样按锁屏处理（进程在已锁状态下启动时事件不会补发，靠黑帧自愈）；
//   - 锁屏时改抓「窗口源」：取标题有效、画面非黑的最大窗口缩略图（应用的实时画面），
//     文件名带 -L 标记（<ts>-L.png），/桌面 据此在回复里说明；
//   - 窗口源也全黑（系统冻结了窗口纹理）时，回退最后一张可用全屏帧，仍带 -L 标记。

const { app, desktopCapturer, screen, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');

const outDir = process.argv[2] || path.join(__dirname, 'shots');
const intervalSec = Math.max(5, Number(process.argv[3]) || 60);

const log = (msg) => { try { process.stderr.write(`[desktop-capture] ${msg}\n`); } catch {} };

// 输出目录建不出来（权限/盘符失效）时给一条可读的致命说明再退出：
// 裸抛异常只会打印栈，父进程看不出原因；退出码 2 + 明确文案便于日志定位。
if (!fs.existsSync(outDir)) {
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (e) {
    log(`fatal: cannot create outDir "${outDir}": ${e.message}`);
    process.exit(2);
  }
}

let running = true;
let locked = false;          // powerMonitor 锁屏标志（事件驱动；黑帧自愈兜底）
let lastGoodPng = null;      // 最后一张可用的全屏帧（锁屏回退用）

log(`ready dir=${outDir} interval=${intervalSec}`);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  for (const line of String(d || '').split(/\r?\n/)) {
    const t = line.trim().toLowerCase();
    if (t === 'exit' || t === 'quit') { running = false; app.quit(); }
    else if (t === 'shot') enqueueCapture('manual'); // 立即拍一张（/桌面）
  }
});

/** 取全部显示器的原生分辨率总和（含 DPI 缩放），作为 thumbnailSize 上限 */
function nativeSize() {
  try {
    let w = 0, h = 0;
    for (const d of screen.getAllDisplays()) {
      // size 是逻辑像素，乘 scaleFactor 得物理像素（高 DPI 屏不缩水）
      w += Math.round(d.size.width * d.scaleFactor);
      h = Math.max(h, Math.round(d.size.height * d.scaleFactor));
    }
    if (w > 0 && h > 0) return { width: w, height: h };
  } catch {}
  return { width: 3840, height: 2160 }; // 兜底：4K 上限，宁大勿小
}

/** 黑帧判定：空图，或抽样像素几乎全黑（锁屏/会话冻结时屏幕源常见全黑） */
function isBlackImage(img) {
  try {
    if (!img || img.isEmpty()) return true;
    const size = img.getSize();
    if (size.width < 8 || size.height < 8) return true;
    const bmp = img.toBitmap(); // BGRA
    if (!bmp || bmp.length < 16) return true;
    let dark = 0, total = 0;
    const stride = size.width * 4;
    for (let y = 0; y < size.height; y += Math.max(1, Math.floor(size.height / 64))) {
      const row = y * stride;
      for (let x = 0; x < size.width; x += Math.max(1, Math.floor(size.width / 64))) {
        const i = row + x * 4;
        if (i + 2 >= bmp.length) continue;
        const b = bmp[i], g = bmp[i + 1], r = bmp[i + 2];
        total++;
        if (b < 10 && g < 10 && r < 10) dark++;
      }
    }
    return total > 0 && dark / total > 0.995;
  } catch { return true; }
}

function stampName(marker) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    + (marker || '');
}

function savePng(buf, file) {
  try {
    fs.writeFileSync(file, buf);
    log(`saved ${path.basename(file)}`);
    return true;
  } catch (e) {
    log(`write fail ${file}: ${e.message}`);
    return false;
  }
}

/** 屏幕源捕获：全部显示器各存一张；全黑/为空的显示器跳过。
 *  返回成功写入的张数（0 = 视为锁屏/冻结，走回退）。 */
async function captureScreens() {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: nativeSize(), // 按屏幕原生分辨率捕获，文字清晰可读
    fetchWindowIcons: false,
  });
  const name = stampName('');
  let ok = 0;
  sources.forEach((src, i) => {
    if (isBlackImage(src.thumbnail)) return; // 黑帧不落盘（锁屏冻结的产物）
    const buf = src.thumbnail.toPNG();
    if (!buf || buf.length === 0) return;
    const suffix = sources.length > 1 ? `-screen${i + 1}` : '';
    if (savePng(buf, path.join(outDir, `${name}${suffix}.png`))) {
      ok++;
      if (i === 0) lastGoodPng = buf; // 主屏帧留作锁屏回退
    }
  });
  return ok;
}

/** 锁屏回退：窗口源 → 最大非黑窗口的实时画面；全黑则回退最后可用全屏帧。
 *  文件名带 -L 标记。返回是否写入。 */
async function captureLocked() {
  const name = stampName('-L');
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: nativeSize(),
      fetchWindowIcons: false,
    });
    const candidates = [];
    for (const src of sources) {
      const title = String(src.name || '').trim();
      if (!title) continue;
      if (/^(program manager|windows input experience|desktop window manager)$/i.test(title)) continue;
      const sz = src.thumbnail.getSize();
      if (sz.width < 200 || sz.height < 150) continue;   // 太小的窗（托盘/悬浮）没信息量
      if (isBlackImage(src.thumbnail)) continue;          // 冻结的黑窗跳过
      candidates.push(src);
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const sa = a.thumbnail.getSize(), sb = b.thumbnail.getSize();
        return sb.width * sb.height - sa.width * sa.height; // 最大的窗口 ≈ 主画面
      });
      const buf = candidates[0].thumbnail.toPNG();
      if (buf && buf.length > 0 && savePng(buf, path.join(outDir, `${name}.png`))) {
        log(`locked-shot window "${candidates[0].name}"`);
        return true;
      }
    }
  } catch (e) {
    log(`window capture fail: ${e.message}`);
  }
  // 窗口源全黑/失败：回退最后一张可用全屏帧（诚实标注仍是 -L）
  if (lastGoodPng) {
    log('locked-shot fallback last-good frame');
    return savePng(lastGoodPng, path.join(outDir, `${name}.png`));
  }
  log('locked-shot failed: no window thumbnails, no last-good frame');
  return false;
}

/** 单次捕获（串行）：未锁 → 屏幕源；已锁/全黑 → 窗口画面回退 */
async function captureOnce(reason) {
  try {
    if (locked && reason !== 'pre-lock') {
      if (await captureLocked()) return;
      // 窗口回退失败（极端），再试一次屏幕源万一恢复
    }
    if ((await captureScreens()) === 0) {
      // 屏幕源全黑（锁屏冻结/会话不可见）：窗口实时画面回退
      await captureLocked();
    }
  } catch (e) {
    log(`capture fail: ${e.message}`);
  }
}

// 捕获串行化：定时周期、/桌面 即时拍、锁屏瞬间抢帧共用一条队列，不交错写文件
let busy = Promise.resolve();
function enqueueCapture(reason) {
  busy = busy.then(() => (running ? captureOnce(reason) : null)).catch(() => {});
  return busy;
}

app.whenReady().then(() => {
  // 锁屏跟踪：锁定瞬间先抢一帧（趁画面还没冻结），解锁后恢复正常屏幕捕获
  try {
    powerMonitor.on('lock-screen', () => {
      locked = true;
      log('lock-screen detected');
      enqueueCapture('pre-lock'); // pre-lock 也走屏幕源优先，抢最后实况
    });
    powerMonitor.on('unlock-screen', () => {
      locked = false;
      log('unlock-screen detected');
    });
  } catch (e) {
    log(`powerMonitor unavailable: ${e.message}`);
  }
  enqueueCapture('boot');
  const timer = setInterval(() => { if (running) enqueueCapture('cycle'); }, intervalSec * 1000);
  if (typeof timer.unref === 'function') timer.unref();
});

app.on('window-all-closed', () => { /* 无窗口常驻 */ });
