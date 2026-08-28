/**
 * @file lib/qrcode.js
 * @description 自包含 QR Code 生成器（无第三方依赖）。
 *              支持 Byte 模式、纠错级别 M、版本 1-6（最长 106 字节，足够机器人分享链接）。
 *              输出 PNG（Node 内置 zlib + 手写 PNG 编码）。
 *
 *              实现遵循 ISO/IEC 18004：
 *              - GF(256) Reed-Solomon 纠错（本原多项式 0x11D）
 *              - 掩码 0-7 + 惩罚评分自动选优
 *              - 格式信息 BCH(15,5)（掩码 0x5412）
 */

import { deflateSync } from 'node:zlib';

// ---------- GF(256) ----------
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x = (x << 1) ^ ((x & 0x80) ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gmul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

// ---------- Reed-Solomon ----------
/** 生成 n 个纠错码字的生成多项式（首一多项式，系数从高到低，gen[0]=1） */
function rsGeneratorPoly(n) {
  let poly = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      // poly[j] 是 x^(D-j) 的系数：
      //   乘 x     → 次数 +1 → next[j]
      //   乘 α^i   → 次数不变 → next[j+1]
      next[j] ^= poly[j];
      next[j + 1] ^= gmul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** 对 data 计算 ecLen 个纠错码字（综合除法） */
function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen); // gen[0] === 1
  const rem = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) {
        rem[i] ^= gmul(gen[i + 1], factor);
      }
    }
  }
  return rem;
}

// ---------- 版本表（纠错级别 M，1-6）----------
// blocks: [ [块数, 每块数据码字], ... ]；total: 总码字数
const VERSIONS_M = {
  1: { total: 26, blocks: [[1, 16]] },   // 容量 14 字节
  2: { total: 44, blocks: [[1, 28]] },   // 26
  3: { total: 70, blocks: [[1, 44]] },   // 42
  4: { total: 100, blocks: [[2, 32]] },  // 62
  5: { total: 134, blocks: [[2, 43]] },  // 84
  6: { total: 172, blocks: [[4, 27]] },  // 106
};

function dataCodewordTotal(v) {
  return VERSIONS_M[v].blocks.reduce((s, [cnt, per]) => s + cnt * per, 0);
}

/** 选择最小可容纳版本 */
function pickVersion(byteLen) {
  for (let v = 1; v <= 6; v++) {
    const dataTotal = dataCodewordTotal(v);
    // 模式(4bit) + 计数(8bit) + 数据 + 终止符(≤4bit)
    if (4 + 8 + byteLen * 8 + 4 <= dataTotal * 8) return v;
  }
  throw new Error(`内容过长（${byteLen} 字节），QR 纠错级别 M 最大支持 106 字节`);
}

// ---------- 码字流 ----------
function buildCodewords(bytes, version) {
  const { blocks, total } = VERSIONS_M[version];
  const dataTotal = dataCodewordTotal(version);

  // 1) 比特流：模式 0100 + 8bit 计数 + 数据 + 终止符 + 填充
  const bits = [];
  const pushBits = (val, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const terminator = Math.min(4, dataTotal * 8 - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCw.push(b);
  }
  let pad = true;
  while (dataCw.length < dataTotal) {
    dataCw.push(pad ? 0xec : 0x11);
    pad = !pad;
  }

  // 2) 分块 + RS 纠错
  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  for (const [cnt, per] of blocks) {
    for (let i = 0; i < cnt; i++) {
      const blk = dataCw.slice(off, off + per);
      off += per;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, (total - dataTotal) / blocks.reduce((s, [c]) => s + c, 0)));
    }
  }

  // 3) 交织：先数据码字（按位置跨块），后纠错码字
  const out = [];
  const maxLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  const maxEc = Math.max(...ecBlocks.map((b) => b.length));
  for (let i = 0; i < maxEc; i++) {
    for (const blk of ecBlocks) if (i < blk.length) out.push(blk[i]);
  }
  return out;
}

// ---------- 矩阵 ----------
function buildMatrix(codewords, version) {
  const size = version * 4 + 17;
  // modules: null=未占用(功能/数据待定)；true/false=模块颜色
  // isFn: 是否功能模块（不参与掩码）
  const modules = Array.from({ length: size }, () => new Array(size).fill(null));
  const isFn = Array.from({ length: size }, () => new Array(size).fill(false));

  const set = (r, c, v) => {
    modules[r][c] = !!v;
    isFn[r][c] = true;
  };

  // 1) 三个定位图案 + 分隔带
  const drawFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inRing = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6);
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        set(rr, cc, inRing || inCore);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2) 校正图形（版本 2-6，中心 [6, 4v+10]）
  if (version >= 2) {
    const centers = [6, version * 4 + 10];
    for (const cr of centers) {
      for (const cc of centers) {
        // 跳过与定位图案重叠的三个角
        if ((cr === 6 && cc === 6) || (cr === 6 && cc === centers[1]) || (cr === centers[1] && cc === 6)) continue;
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            const ring = Math.max(Math.abs(r), Math.abs(c));
            set(cr + r, cc + c, ring !== 1);
          }
        }
      }
    }
  }

  // 3) 时序图形（行 6 / 列 6）
  for (let i = 8; i < size - 8; i++) {
    if (!isFn[6][i]) set(6, i, i % 2 === 0);
    if (!isFn[i][6]) set(i, 6, i % 2 === 0);
  }

  // 4) 固定暗模块
  set(size - 8, 8, true);

  // 5) 预留格式信息区（先标功能，稍后填位）
  //    拷贝 1: 行 8 列 0-8（除时序 (8,6)）+ 列 8 行 0-7（除时序 (6,8)）= 15 模块
  //    拷贝 2: 列 8 行 size-7..size-1（7 模块）+ 行 8 列 size-8..size-1（8 模块）= 15 模块
  //    暗模块 (size-8, 8) 独立于格式信息（已在步骤 4 标记）
  for (let i = 0; i <= 8; i++) {
    if (!isFn[8][i]) { modules[8][i] = false; isFn[8][i] = true; }
    if (!isFn[i][8]) { modules[i][8] = false; isFn[i][8] = true; }
  }
  for (let i = 0; i < 7; i++) {
    if (!isFn[size - 1 - i][8]) { modules[size - 1 - i][8] = false; isFn[size - 1 - i][8] = true; }
  }
  for (let i = 0; i < 8; i++) {
    if (!isFn[8][size - 1 - i]) { modules[8][size - 1 - i] = false; isFn[8][size - 1 - i] = true; }
  }

  // 6) 数据 Zigzag 放置（超出码字流的剩余位填 0，V2-V6 有 7 个 remainder bits）
  const bitLen = codewords.length * 8;
  let bitIdx = 0;
  let col = size - 1;
  let upward = true;
  while (col > 0) {
    if (col === 6) col--; // 跳过时序列
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (!isFn[row][c]) {
          let bit = 0;
          if (bitIdx < bitLen) {
            const byte = codewords[bitIdx >> 3];
            bit = (byte >> (7 - (bitIdx & 7))) & 1;
          }
          modules[row][c] = !!bit;
          bitIdx++;
        }
      }
    }
    upward = !upward;
    col -= 2;
  }
  if (bitIdx > bitLen + 7) {
    throw new Error(`数据位放置异常: ${bitIdx} > ${bitLen}+7`);
  }

  return { size, modules, isFn };
}

// ---------- 掩码与格式信息 ----------
const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** 格式信息 15bit：EC=M(00) + 掩码 3bit + BCH(10) + XOR 0x5412（LFSR 除法） */
function formatBits(mask) {
  const data = mask; // M 的 EC 位是 00，data = 0<<3 | mask
  let rem = data;
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

/** 按 QR 规范写入格式信息（对照 jsQR/zxing 解码器的读取约定：MSB 在 (8,0)） */
function placeFormat(matrix, mask) {
  const { size, modules } = matrix;
  const bits = formatBits(mask);
  const bit = (i) => (bits >>> i) & 1; // i: 0=LSB, 14=MSB

  // 拷贝 1（左上 L 形）：行 8 左→右（b14→b7，跳过时序 (8,6)），再列 8 下→上（b6→b0）
  for (let i = 0; i <= 5; i++) modules[8][i] = !!bit(14 - i);
  modules[8][7] = !!bit(8);
  modules[8][8] = !!bit(7);
  modules[7][8] = !!bit(6);
  for (let r = 5; r >= 0; r--) modules[r][8] = !!bit(r);

  // 拷贝 2：列 8 下→上（行 size-1..size-7 = b14..b8），行 8 右侧从左→右（列 size-8..size-1 = b7..b0）
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = !!bit(14 - i);
  for (let i = 0; i < 8; i++) modules[8][size - 8 + i] = !!bit(7 - i);

  // 固定暗模块（独立于格式信息，最后写入确保为暗）
  modules[size - 8][8] = true;
}

// ---------- 惩罚评分 ----------
function penalty(matrix) {
  const { size, modules } = matrix;
  let score = 0;

  // N1: 行/列连续同色 ≥5
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < size; i++) {
      let run = 1;
      let prev = pass === 0 ? modules[i][0] : modules[0][i];
      for (let j = 1; j < size; j++) {
        const cur = pass === 0 ? modules[i][j] : modules[j][i];
        if (cur === prev) {
          run++;
        } else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
          prev = cur;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
  }

  // N2: 2x2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const m = modules[r][c];
      if (modules[r][c + 1] === m && modules[r + 1][c] === m && modules[r + 1][c + 1] === m) {
        score += 3;
      }
    }
  }

  // N3: 类寻像器图案 1011101 0000 / 0000 1011101（行/列）
  const PAT_A = [true, false, true, true, true, false, true, false, false, false, false];
  const PAT_B = [false, false, false, false, true, false, true, true, true, false, true];
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < size; i++) {
      for (let j = 0; j <= size - 11; j++) {
        let matchA = true;
        let matchB = true;
        for (let k = 0; k < 11; k++) {
          const v = pass === 0 ? modules[i][j + k] : modules[j + k][i];
          if (v !== PAT_A[k]) matchA = false;
          if (v !== PAT_B[k]) matchB = false;
          if (!matchA && !matchB) break;
        }
        if (matchA) score += 40;
        if (matchB) score += 40;
      }
    }
  }

  // N4: 暗模块比例
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) dark++;
    }
  }
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return score;
}

// ---------- 主入口 ----------
/**
 * 生成 QR 矩阵（自动选版本 1-6 / EC-M / 最优掩码）
 * @param {string} text
 * @returns {{size:number, modules:boolean[][]}}
 */
export function qrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  if (bytes.length === 0) throw new Error('QR 内容为空');
  const version = pickVersion(bytes.length);
  const codewords = buildCodewords(bytes, version);
  const base = buildMatrix(codewords, version);

  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    // 拷贝并给数据模块施加掩码
    const modules = base.modules.map((row) => row.slice());
    for (let r = 0; r < base.size; r++) {
      for (let c = 0; c < base.size; c++) {
        if (!base.isFn[r][c] && MASK_FNS[mask](r, c)) {
          modules[r][c] = !modules[r][c];
        }
      }
    }
    const candidate = { size: base.size, modules };
    placeFormat(candidate, mask);
    const s = penalty(candidate);
    if (s < bestScore) {
      bestScore = s;
      best = candidate;
    }
  }
  return best;
}

// ---------- PNG 编码 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * 生成 QR PNG 图片
 * @param {string} text QR 内容
 * @param {object} [opts] scale(每模块像素,默认8) quiet(静区模块数,默认4) marginPx(留白像素,默认16)
 * @returns {Buffer} PNG 数据
 */
export function qrPng(text, opts = {}) {
  const scale = Number(opts.scale) || 8;
  const quiet = Number(opts.quiet) || 4;
  const marginPx = opts.marginPx === undefined ? 16 : Number(opts.marginPx);

  const { size, modules } = qrMatrix(text);
  const dim = (size + quiet * 2) * scale;
  const full = dim + marginPx * 2;

  // 灰度图：白底
  const raw = Buffer.alloc(full * (full + 1), 0xff);
  for (let y = 0; y < full; y++) {
    raw[y * (full + 1)] = 0; // 每行 filter byte 0
  }
  const setPx = (x, y, v) => {
    raw[y * (full + 1) + 1 + x] = v;
  };
  const origin = marginPx + quiet * scale;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!modules[r][c]) continue;
      const x0 = origin + c * scale;
      const y0 = origin + r * scale;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          setPx(x0 + dx, y0 + dy, 0x00);
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(full, 0);
  ihdr.writeUInt32BE(full, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 0;  // color type: grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
