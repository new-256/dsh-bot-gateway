// 生成文件传输测试样本：真实可打开的（PDF/TXT/MD/MP3/WAV）+ 容器头合规的传输桩（MP4/AVI/AAC/M4A/FLAC/MKV）+ 50MB 大文件
// 用法: node make-format-samples.mjs <输出目录>
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const outDir = process.argv[2];
if (!outDir) { console.error('用法: node make-format-samples.mjs <输出目录>'); process.exit(1); }
await mkdir(outDir, { recursive: true });

// --- 1. 真实 PDF（带正确 xref）---
function makePdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 260 140] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null, // stream 占位，后填
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = 'BT /F1 16 Tf 20 90 Td (Ge Shi Wan Neng Chuan Shu Ce Shi) Tj ET\nBT /F1 12 Tf 20 60 Td (PDF - OK) Tj ET';
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let body = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xrefPos = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

// --- 2. 真实 MP3（MPEG-1 Layer3 128kbps 44.1kHz 静音帧 ×38 ≈ 1 秒）---
function makeMp3() {
  const frame = Buffer.alloc(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = [];
  for (let i = 0; i < 38; i++) frames.push(frame);
  return Buffer.concat(frames);
}

// --- 3. 真实 WAV（PCM 16bit 单声道 8kHz 0.5 秒静音）---
function makeWav() {
  const samples = 4000;
  const dataLen = samples * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);   // PCM
  buf.writeUInt16LE(1, 22);   // mono
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  return buf;
}

// --- 4. 容器头合规的传输桩（结构合法但不含真实媒体数据，验证通道不分内容类型）---
function box(type, payload) {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(8 + payload.length, 0);
  b.write(type, 4, 'ascii');
  payload.copy(b, 8);
  return b;
}
function makeMp4Stub() {
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('isom', 'ascii'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2avc1mp41', 'ascii')]));
  const mdat = box('mdat', Buffer.alloc(1024));
  return Buffer.concat([ftyp, box('free', Buffer.alloc(64)), mdat]);
}
function makeAviStub() {
  const head = Buffer.alloc(128);
  head.write('RIFF', 0, 'ascii'); head.writeUInt32LE(120, 4); head.write('AVI ', 8, 'ascii');
  head.write('LIST', 12, 'ascii'); head.writeUInt32LE(108, 16); head.write('hdrl', 20, 'ascii');
  head.write('avih', 24, 'ascii'); head.writeUInt32LE(56, 28);
  return head;
}
function makeAacStub() {
  // ADTS: AAC-LC 44.1kHz 单声道
  const frames = [];
  for (let i = 0; i < 10; i++) {
    const f = Buffer.alloc(81);
    f[0] = 0xff; f[1] = 0xf1; f[2] = 0x50; f[3] = 0x80; f[4] = 0x01; f[5] = 0x1f; f[6] = 0xfc;
    frames.push(f);
  }
  return Buffer.concat(frames);
}
function makeM4aStub() {
  return Buffer.concat([box('ftyp', Buffer.concat([Buffer.from('M4A ', 'ascii'), Buffer.from([0, 0, 0, 0]), Buffer.from('M4A mp42isom', 'ascii')])), box('free', Buffer.alloc(256))]);
}
function makeFlacStub() {
  const head = Buffer.alloc(38);
  head.write('fLaC', 0, 'ascii');
  head[4] = 0x00; head[5] = 0x00; head[6] = 0x22; // STREAMINFO, 34 字节
  return head;
}
function makeMkvStub() {
  const b = Buffer.alloc(256);
  b[0] = 0x1a; b[1] = 0x45; b[2] = 0xdf; b[3] = 0xa3; // EBML magic
  b[4] = 0x9f; // 长度
  b.write('webm-matroska-transport-stub', 8, 'ascii');
  return b;
}

const samples = [
  ['01-文档测试.txt', Buffer.from('TXT 传输测试：如果你能打开这个文件，文本类通道正常。\n', 'utf8')],
  ['02-文档测试.md', Buffer.from('# MD 传输测试\n\nMarkdown 文件内容。\n', 'utf8')],
  ['03-文档测试.pdf', makePdf()],
  ['07-音频测试-静音1秒.mp3', makeMp3()],
  ['08-音频测试-静音半秒.wav', makeWav()],
  ['09-音频测试.aac', makeAacStub()],
  ['10-音频测试.m4a', makeM4aStub()],
  ['11-音频测试.flac', makeFlacStub()],
  ['12-视频测试.mp4', makeMp4Stub()],
  ['13-视频测试.avi', makeAviStub()],
  ['14-视频测试.mkv', makeMkvStub()],
];

for (const [name, buf] of samples) {
  await writeFile(join(outDir, name), buf);
  console.log(`生成 ${name} (${buf.length}B)`);
}
console.log('Node 侧样本完成（DOCX/XLSX/PPTX/ZIP/大文件由 PowerShell 生成）');
