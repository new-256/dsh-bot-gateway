// 用 jsQR 解码自己生成的 QR —— 本地预言机测试
// 依赖 test/jsQR.cjs（不随仓库分发）：
//   curl -sL -o test/jsQR.cjs https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js
// 缺失时自动跳过（退出码 0）
import { qrPng } from '../lib/qrcode.js';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const jsqrPath = fileURLToPath(new URL('./jsQR.cjs', import.meta.url));
if (!existsSync(jsqrPath)) {
  console.log('⊘ 跳过：test/jsQR.cjs 不存在（获取：curl -sL -o test/jsQR.cjs https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js）');
  process.exit(0);
}
const require = createRequire(import.meta.url);
const jsQR = require('./jsQR.cjs');

let failed = 0;
const cases = [
  'HELLO WORLD QR TEST 1234567890',
  'https://q.qq.com/s/abcdef123456',
  'A'.repeat(106),
  '中文内容测试',
];

for (const text of cases) {
  const png = qrPng(text, { scale: 4, quiet: 4, marginPx: 8 });
  const { w, h, rgba } = pngToRgba(png);
  const result = jsQR(rgba, w, h);
  const ok = result && result.data === text;
  console.log(`${ok ? '✓' : '❌'} "${text.slice(0, 25)}${text.length > 25 ? '…' : ''}" → ${result ? JSON.stringify(result.data).slice(0, 40) : '解码失败'}`);
  if (!ok) failed++;
}

function pngToRgba(buf) {
  // 最小 PNG 解析：IHDR + IDAT（仅支持灰度 8bit，我们自己的输出）
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idatChunks = [];
  let pos = 8;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || colorType !== 0) throw new Error(`仅支持 8bit 灰度, got ${bitDepth}/${colorType}`);
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const { inflateSync } = require('node:zlib');
  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = w; // 灰度 8bit 每行 w 字节 + 1 filter 字节
  const gray = Buffer.alloc(w * h);
  const bpp = 1;
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const prev = y > 0 ? gray.slice((y - 1) * w, y * w) : null;
    for (let x = 0; x < w; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + Math.floor((a + b) / 2)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      gray[y * w + x] = v;
    }
  }
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = gray[i];
    rgba[i * 4 + 3] = 255;
  }
  return { w, h, rgba };
}

process.exit(failed ? 1 : 0);
