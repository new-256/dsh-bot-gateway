// 会话事件扫描：统计用户消息里出现过的 face 标记（[表情:名] / [表情:#id]）
// 用途：NT QQ 真实 face id 地面真相 —— 用户客户端发出的 id 经 NapCat 到达，
// 我们表认不认得、认成了什么，一翻便知。
import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const files = process.argv.slice(2);
const tally = new Map();
const samples = [];
for (const f of files) {
  const buf = readFileSync(f);
  const text = zstdDecompressSync(buf).toString('utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type !== 'user/message') continue;
    const content = ev.data?.message?.content;
    let txt = '';
    if (Array.isArray(content)) txt = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    else if (typeof content === 'string') txt = content;
    const re = /\[表情:([^\[\]]{1,14})\]/g;
    let m;
    while ((m = re.exec(txt)) !== null) {
      const k = m[1];
      tally.set(k, (tally.get(k) || 0) + 1);
      if (samples.length < 40) samples.push(txt.replace(/\n+/g, ' ').slice(0, 60));
    }
  }
}
console.log('=== 用户消息表情统计 ===');
for (const [k, n] of [...tally.entries()].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(3)}  ${k}`);
console.log('\n=== 样本（前 12 条含表情的用户消息） ===');
for (const s of samples.slice(0, 12)) console.log('  ' + s);
