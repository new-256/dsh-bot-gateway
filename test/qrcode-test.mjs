// QR 生成器自测：结构不变量 + PNG 文件格式 + 输出测试图
import { qrMatrix, qrPng } from '../lib/qrcode.js';
import { writeFileSync } from 'node:fs';

const tests = ['HELLO WORLD QR TEST 1234567890', 'https://q.qq.com/s/abcdef123456', 'A'.repeat(106)];
let failed = 0;

for (const t of tests) {
  try {
    const m = qrMatrix(t);
    // 不变量检查
    const size = m.size;
    if (size < 21 || size > 41) { console.log(`❌ "${t.slice(0, 20)}" 尺寸异常: ${size}`); failed++; continue; }
    // 定位图案四角核验
    const core = (r, c) => m.modules[r][c];
    const finderOk = core(3, 3) === true && core(0, 0) === true && core(0, 6) === true
      && core(6, 0) === true && core(size - 4, 3) === true && core(3, size - 4) === true;
    // 暗模块
    const darkOk = m.modules[size - 8][8] === true;
    // 时序
    let timingOk = true;
    for (let i = 8; i < size - 8; i++) {
      if (m.modules[6][i] !== (i % 2 === 0)) timingOk = false;
      if (m.modules[i][6] !== (i % 2 === 0)) timingOk = false;
    }
    // 无空模块
    let noNull = true;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m.modules[r][c] === null) noNull = false;
    // 暗模块比例 30-60%
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m.modules[r][c]) dark++;
    const pct = (dark * 100) / (size * size);
    const ratioOk = pct > 30 && pct < 60;
    const ok = finderOk && darkOk && timingOk && noNull && ratioOk;
    console.log(`${ok ? '✓' : '❌'} "${t.slice(0, 25)}${t.length > 25 ? '…' : ''}" v=${(size - 17) / 4} size=${size} dark=${pct.toFixed(1)}% ${!ok ? `(finder=${finderOk} dark=${darkOk} timing=${timingOk} null=${noNull} ratio=${ratioOk})` : ''}`);
    if (!ok) failed++;
  } catch (e) {
    console.log(`❌ "${t.slice(0, 20)}" 抛错: ${e.message}`);
    failed++;
  }
}

// 超长应报错
try {
  qrMatrix('X'.repeat(107));
  console.log('❌ 超长未报错');
  failed++;
} catch (e) {
  console.log(`✓ 超长正确报错: ${e.message.slice(0, 40)}…`);
}

// PNG 格式验证
const png = qrPng('HELLO WORLD QR TEST 1234567890', { scale: 8, quiet: 4 });
const sigOk = png.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const w = png.readUInt32BE(16);
const h = png.readUInt32BE(20);
const ihdrCrcOk = png.readUInt32BE(29) === crc32buf(png.slice(12, 29));
console.log(`${sigOk && ihdrCrcOk ? '✓' : '❌'} PNG: ${png.length} bytes, ${w}x${h}, sig=${sigOk}, ihdrCRC=${ihdrCrcOk}`);
if (!(sigOk && ihdrCrcOk)) failed++;

function crc32buf(buf) {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  let c = 0xffffffff;
  for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

writeFileSync(process.env.TEMP + '\\qr-test.png', png);
console.log(`测试图已保存: ${process.env.TEMP}\\qr-test.png`);
process.exit(failed ? 1 : 0);
