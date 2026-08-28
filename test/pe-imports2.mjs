// 列出 PE 从指定 DLL 导入的符号名
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const wantDll = process.argv[3]?.toLowerCase();
const buf = readFileSync(file);

const eLfanew = buf.readUInt32LE(0x3c);
const coffOff = eLfanew + 4;
const numSections = buf.readUInt16LE(coffOff + 2);
const sizeOptHeader = buf.readUInt16LE(coffOff + 16);
const optOff = coffOff + 20;
const is64 = buf.readUInt16LE(optOff) === 0x20b;
const ddOff = optOff + (is64 ? 112 : 96);
const importDirRva = buf.readUInt32LE(ddOff + 8);

const secOff = optOff + sizeOptHeader;
const sections = [];
for (let i = 0; i < numSections; i++) {
  const s = secOff + i * 40;
  sections.push({ va: buf.readUInt32LE(s + 12), vs: buf.readUInt32LE(s + 8), raw: buf.readUInt32LE(s + 20), rs: buf.readUInt32LE(s + 16) });
}
const rvaToOff = (rva) => {
  for (const s of sections) if (rva >= s.va && rva < s.va + Math.max(s.vs, s.rs)) return s.raw + (rva - s.va);
  return null;
};

let descOff = rvaToOff(importDirRva);
while (true) {
  const nameRva = buf.readUInt32LE(descOff + 12);
  if (!nameRva) break;
  const nameOff = rvaToOff(nameRva);
  let end = nameOff; while (buf[end] !== 0) end++;
  const dllName = buf.toString('ascii', nameOff, end);
  const iatRva = buf.readUInt32LE(descOff + 16);
  let iatOff = rvaToOff(iatRva);
  const syms = [];
  for (let i = 0; ; i++) {
    const thunk = is64 ? Number(buf.readBigUInt64LE(iatOff + i * 8)) : buf.readUInt32LE(iatOff + i * 4);
    if (thunk === 0) break;
    const ordFlag = is64 ? 0x8000000000000000 : 0x80000000;
    if ((thunk & ordFlag) === ordFlag) { syms.push(`ord#${thunk & 0xffff}`); continue; }
    const fnOff = rvaToOff(thunk);
    let e2 = fnOff + 2; while (buf[e2] !== 0) e2++;
    syms.push(buf.toString('ascii', fnOff + 2, e2));
  }
  if (!wantDll || dllName.toLowerCase() === wantDll) {
    console.log(`=== ${dllName} (${syms.length} 符号) ===`);
    syms.forEach((s) => console.log('  ' + s));
  }
  descOff += 20;
}
