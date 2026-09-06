'use strict';
// 桌面截图捕获器（Electron 主进程，独立进程运行）
// 用法：electron.exe desktop-capture.js <输出目录> [间隔秒]
// 每隔 interval 秒用 desktopCapturer 捕获全部屏幕，按时间戳写入输出目录。
// 退出：向 stdout 写入 "exit" 或直接杀进程。

const { app, desktopCapturer, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const outDir = process.argv[2] || path.join(__dirname, 'shots');
const intervalSec = Math.max(5, Number(process.argv[3]) || 60);

if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

let running = true;

process.stdout.write(`[desktop-capture] ready dir=${outDir} interval=${intervalSec}\n`);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  const t = String(d || '').trim().toLowerCase();
  if (t === 'exit' || t === 'quit') { running = false; app.quit(); }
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

async function captureOnce() {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: nativeSize(), // 按屏幕原生分辨率捕获，文字清晰可读
      fetchWindowIcons: false,
    });
    const stamp = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const name = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}`
      + `-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
    sources.forEach((src, i) => {
      const buf = src.thumbnail.toPNG();
      if (!buf || buf.length === 0) return;
      const suffix = sources.length > 1 ? `-screen${i + 1}` : '';
      const file = path.join(outDir, `${name}${suffix}.png`);
      try { fs.writeFileSync(file, buf); process.stdout.write(`[desktop-capture] saved ${file}\n`); }
      catch (e) { process.stdout.write(`[desktop-capture] write fail ${file}: ${e.message}\n`); }
    });
  } catch (e) {
    process.stdout.write(`[desktop-capture] capture fail: ${e.message}\n`);
  }
}

async function loop() {
  await captureOnce();
  const timer = setInterval(async () => {
    if (!running) return;
    await captureOnce();
  }, intervalSec * 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

app.whenReady().then(() => {
  loop();
});

app.on('window-all-closed', () => { /* 无窗口常驻 */ });
