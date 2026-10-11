/**
 * @file test/download-test.mjs
 * @description 锁定 downloadToFile：进度经 onProgress 回调上报，且**不得**引用调用方的
 *              闭包变量。
 *
 * 背景（真实缺陷 S1）：downloadToFile 定义在模块作用域，却直接给
 * createNapCatProcessManager 工厂内的局部 `progress` 赋值。模块级函数看不到工厂闭包，
 * 于是 fetch 拿到响应头后立刻抛 `ReferenceError: progress is not defined` ——
 * 「无 Docker 机器走 WSL 慢路径一键安装」100% 失败，面板只显示不可诊断的报错。
 * 此处既验证功能，也用静态检查防止「跨作用域引用」回归。
 */

import { createServer } from 'node:http';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { downloadToFile } from '../lib/napcat-process.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');

function assert(cond, msg) {
  if (!cond) {
    console.error(`  ❌ 断言失败: ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  }
}

const PAYLOAD = Buffer.from('x'.repeat(50000));
const dest = join(tmpdir(), `gw-download-test-${Date.now()}.bin`);

console.log('=== 测试: downloadToFile 进度回调与作用域安全 ===');

// 1. 静态检查：函数体内不得出现裸 `progress.` 赋值（那是工厂闭包变量）
const src = readFileSync(join(REPO, 'lib', 'napcat-process.js'), 'utf8');
const fnStart = src.indexOf('export async function downloadToFile(');
assert(fnStart > 0, '未找到 downloadToFile 定义');
const fnBody = src.slice(fnStart, src.indexOf('\n}', fnStart));
assert(!/(^|[^.\w])progress\.(total|bytes)\s*=/.test(fnBody),
  'downloadToFile 内不得直接给 progress.* 赋值（模块作用域看不到工厂闭包，会抛 ReferenceError）');
assert(/onProgress/.test(fnBody), 'downloadToFile 应经 onProgress 回调上报进度');

const srv = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(PAYLOAD.length) });
  res.end(PAYLOAD);
});

try {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const seen = { total: 0, bytes: 0 };
  let threw = null;
  try {
    await downloadToFile(`http://127.0.0.1:${port}/file.bin`, dest, {
      log: { info() {} },
      onProgress: (p) => {
        if (p.total) seen.total = p.total;
        if (p.bytes) seen.bytes = p.bytes;
      },
    });
  } catch (e) {
    threw = e;
  }

  assert(!threw, `downloadToFile 不应抛错，实际: ${threw && threw.message}`);
  assert(!/progress is not defined/.test(String(threw && threw.message)), '不得出现 progress 未定义的 ReferenceError');
  assert(seen.total === PAYLOAD.length, `onProgress 应收到 total=${PAYLOAD.length}，实际 ${seen.total}`);
  assert(seen.bytes === PAYLOAD.length, `onProgress 应收到累计 bytes=${PAYLOAD.length}，实际 ${seen.bytes}`);
  assert(existsSync(dest), '目标文件应已落盘');
  assert(readFileSync(dest).length === PAYLOAD.length, '落盘内容长度应与源一致');

  console.log('  ✅ 进度回调（total/bytes）正确上报');
  console.log('  ✅ 文件正确落盘，无 ReferenceError');
  console.log('  ✅ 静态检查：函数体未跨作用域引用 progress');
  console.log('  ✅ downloadToFile 验证成功！');
} finally {
  srv.close();
  rmSync(dest, { force: true });
}
