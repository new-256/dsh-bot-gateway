// 探针 6：逐格式实测文件传输通道。
// 用法: node file-format-probe.mjs <host> <targetQQ> <样本目录>
// 逐个 upload_private_file base64:// 发送，逐文件计时报告。大文件 300s 超时，间隔 1.5s 防限频。
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const [host, target, dir] = process.argv.slice(2);
if (!host || !target || !dir) { console.error('用法: node file-format-probe.mjs <host> <targetQQ> <样本目录>'); process.exit(1); }

const files = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name).sort();

const ws = new WebSocket(`ws://${host}:3001`);
const pending = new Map();

ws.onmessage = (ev) => {
  let msg;
  try { msg = JSON.parse(String(ev.data)); } catch { return; }
  const p = pending.get(msg.echo);
  if (p) {
    pending.delete(msg.echo);
    clearTimeout(p.timer);
    p.resolve(msg);
  }
};
ws.onerror = () => { console.error('WS 连接失败'); process.exit(1); };

function sendOne(name) {
  return new Promise(async (resolve, reject) => {
    try {
      const path = join(dir, name);
      const s = await stat(path);
      const buf = await readFile(path);
      const echo = `probe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const timeoutMs = s.size > 10 * 1024 * 1024 ? 300000 : 60000;
      const t0 = Date.now();
      const timer = setTimeout(() => { pending.delete(echo); resolve({ status: 'timeout', retcode: -1, ms: Date.now() - t0, size: s.size }); }, timeoutMs);
      pending.set(echo, { resolve: (msg) => resolve({ ...msg, ms: Date.now() - t0, size: s.size }), timer });
      ws.send(JSON.stringify({
        action: 'upload_private_file',
        params: { user_id: Number(target), file: `base64://${buf.toString('base64')}`, name },
        echo,
      }));
    } catch (e) { reject(e); }
  });
}

const results = [];
ws.onopen = async () => {
  for (const name of files) {
    const s = await stat(join(dir, name));
    const sizeKB = s.size / 1024;
    process.stdout.write(`发送 ${name} (${sizeKB < 1024 ? sizeKB.toFixed(1) + 'KB' : (sizeKB / 1024).toFixed(1) + 'MB'}) ... `);
    const r = await sendOne(name);
    const ok = r.status === 'ok' && r.retcode === 0;
    console.log(ok ? `OK ${(r.ms / 1000).toFixed(1)}s file_id=${(r.data?.file_id || '').slice(0, 12)}` : `FAIL status=${r.status} retcode=${r.retcode} msg=${JSON.stringify(r.message || r.wording || '').slice(0, 120)}`);
    results.push({ name, size: s.size, ok, ms: r.ms, retcode: r.retcode });
    await new Promise((res) => setTimeout(res, 1500));
  }
  const okCount = results.filter((r) => r.ok).length;
  console.log(`\n=== 汇总: ${okCount}/${results.length} 成功 ===`);
  ws.close();
  process.exit(0);
};
