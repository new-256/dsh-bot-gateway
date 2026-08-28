// 验证 QQ 登录二维码：解码后应包含 txz.qq.com 登录链接
// 依赖 test/jsQR.cjs（不随仓库分发）与 %TEMP%\wsl-login-qr.png（运行时产物）—— 缺失时跳过
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const qrPngPath = process.env.TEMP + '\\wsl-login-qr.png';
if (!existsSync(fileURLToPath(new URL('./jsQR.cjs', import.meta.url))) || !existsSync(qrPngPath)) {
  console.log('⊘ 跳过：缺少 test/jsQR.cjs 或运行时二维码样本');
  process.exit(0);
}
const require = createRequire(import.meta.url);
const jsQR = require('./jsQR.cjs');

function pngToRgba(buf) {
  let w = 0, h = 0;
  const idat = [];
  let pos = 8;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); if (data[8] !== 8 || data[9] !== 0) throw new Error('仅支持 8bit 灰度'); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = require('node:zlib').inflateSync(Buffer.concat(idat));
  const gray = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (w + 1)];
    const row = raw.slice(y * (w + 1) + 1, (y + 1) * (w + 1));
    for (let x = 0; x < w; x++) {
      const a = x > 0 ? row[x - 1] : 0;
      const b = y > 0 ? gray[(y - 1) * w + x] : 0;
      const c = y > 0 && x > 0 ? gray[(y - 1) * w + x - 1] : 0;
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

const png = readFileSync(process.env.TEMP + '\\wsl-login-qr.png');
const { w, h, rgba } = pngToRgba(png);
const result = jsQR(rgba, w, h);
if (result) {
  const ok = result.data.includes('txz.qq.com');
  console.log('✅ QQ 登录二维码解码成功:');
  console.log('内容:', result.data);
  console.log(ok ? '✅ 为 txz.qq.com 登录链接 —— 手机 QQ 扫码即可登录' : '⚠️ 内容不含 txz.qq.com');
  process.exit(ok ? 0 : 1);
} else {
  console.log('❌ 二维码解码失败');
  process.exit(1);
}
