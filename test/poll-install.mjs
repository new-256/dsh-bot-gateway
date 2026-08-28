// 轮询 NapCat 安装进度直到完成/失败
const start = Date.now();
let last = '';
while (Date.now() - start < 420000) {
  try {
    const r = await fetch('http://127.0.0.1:53035/bot-gateway/api/status', { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const p = j.napcatProc;
    let line = `${p.progress.phase} installed=${p.installed} running=${p.running} err=${p.lastError || '-'}`;
    if (p.progress.phase === 'downloading') {
      line += ` ${p.progress.bytes}/${p.progress.total} (${(100 * p.progress.bytes / (p.progress.total || 1)).toFixed(0)}%)`;
    }
    if (line !== last) {
      console.log(`[${Math.round((Date.now() - start) / 1000)}s] ${line}`);
      last = line;
    }
    if (p.installed && (p.running || p.progress.phase === 'done')) {
      console.log(`🎉 安装流程完成! installed=${p.installed} running=${p.running} pid=${p.pid}`);
      break;
    }
    if (p.lastError && !p.installing && !p.installed) {
      console.log('❌ 安装失败:', p.lastError);
      break;
    }
  } catch (e) {
    console.log('poll err:', e.message);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
