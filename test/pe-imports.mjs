// 解析 PE 文件的导入表，列出静态依赖 DLL
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const buf = readFileSync(file);

const eLfanew = buf.readUInt32LE(0x3c);
const peSig = buf.readUInt32LE(eLfanew);
if (peSig !== 0x4550) throw new Error('not PE');

const coffOff = eLfanew + 4;
const machine = buf.readUInt16LE(coffOff);
const numSections = buf.readUInt16LE(coffOff + 2);
const sizeOptHeader = buf.readUInt16LE(coffOff + 16);

const optOff = coffOff + 20;
const magic = buf.readUInt16LE(optOff);
const is64 = magic === 0x20b;

// Data directory: PE32 at optOff+96, PE32+ at optOff+112
const ddOff = optOff + (is64 ? 112 : 96);
const importDirRva = buf.readUInt32LE(ddOff + 8);
const importDirSize = buf.readUInt32LE(ddOff + 12);

// Section table
const secOff = optOff + sizeOptHeader;
const sections = [];
for (let i = 0; i < numSections; i++) {
  const s = secOff + i * 40;
  sections.push({
    virtualAddress: buf.readUInt32LE(s + 12),
    virtualSize: buf.readUInt32LE(s + 8),
    rawPointer: buf.readUInt32LE(s + 20),
    rawSize: buf.readUInt32LE(s + 16),
  });
}
function rvaToOff(rva) {
  for (const s of sections) {
    if (rva >= s.virtualAddress && rva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize)) {
      return s.rawPointer + (rva - s.virtualAddress);
    }
  }
  return null;
}

console.log(`machine=0x${machine.toString(16)} ${is64 ? 'PE32+' : 'PE32'} sections=${numSections} importRVA=0x${importDirRva.toString(16)}`);

if (!importDirRva) { console.log('无导入表'); process.exit(0); }

let descOff = rvaToOff(importDirRva);
const dlls = [];
while (true) {
  const nameRva = buf.readUInt32LE(descOff + 12);
  if (!nameRva) break;
  const nameOff = rvaToOff(nameRva);
  let end = nameOff;
  while (buf[end] !== 0) end++;
  const name = buf.toString('ascii', nameOff, end);
  const firstThunk = buf.readUInt32LE(descOff + 16);
  dlls.push(name);
  descOff += 20;
}
console.log('=== 静态导入 DLL ===');
dlls.sort().forEach((d) => console.log(d));
