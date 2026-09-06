/**
 * @file media-test.mjs
 * @description MediaStore 单测：入库落盘布局、JSONL 索引、内容寻址去重、体积上限、
 *              类型白名单、检索过滤、文件名消毒、agent 说明生成。
 *              注入 fetchImpl，不打网络。
 * 运行：node test/media-test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaStore } from '../lib/media.js?v=63';

const log = { info: () => {}, warn: () => {}, error: () => {} };
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${e.message}`);
    failed++;
  }
}

/** 构造一个假 Response（带 headers.get / arrayBuffer） */
function fakeRes(body, { status = 200, mime = 'image/png' } = {}) {
  const buf = Buffer.from(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? mime : String(k).toLowerCase() === 'content-length' ? String(buf.length) : null) },
    arrayBuffer: async () => buf,
  };
}

const ws = await mkdtemp(join(tmpdir(), 'bg-media-'));
const cfg = { enabled: true, maxBytes: 1024, maxPerMessage: 3, kinds: ['image', 'file', 'record'], retentionDays: 0, timeoutMs: 5000 };
const store = new MediaStore({
  log,
  getConfig: () => cfg,
  fetchImpl: async (url) => {
    if (url.includes('big')) return fakeRes('x'.repeat(4096), { mime: 'application/pdf' });
    if (url.includes('fail')) return fakeRes('', { status: 404 });
    if (url.includes('doc')) return fakeRes('hello doc', { mime: 'text/plain' });
    return fakeRes('PNGDATA-A', { mime: 'image/png' });
  },
});

await test('入库：按月分区落盘 + 索引追加 + 相对路径', async () => {
  const res = await store.ingest(ws, [{ kind: 'image', name: '截图.png', url: 'https://cdn/x/a.png', from: '张三' }]);
  assert.equal(res.saved.length, 1, '应成功入库 1 项');
  const rec = res.saved[0];
  assert.match(rec.file, /^data\/media\/\d{4}-\d{2}\/\d{2}-\d{6}-[0-9a-f]{8}\.png$/, `落盘路径格式不符: ${rec.file}`);
  assert.ok(existsSync(join(ws, rec.file)), '文件应真实存在');
  assert.equal(rec.kind, 'image');
  assert.equal(rec.name, '截图.png');
  assert.equal(rec.from, '张三');
  const idx = await readFile(join(ws, 'data', 'media', 'index.jsonl'), 'utf8');
  const lines = idx.trim().split('\n');
  assert.equal(lines.length, 1, '索引应有 1 行');
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.sha.length, 8, 'sha8 应入索引');
  assert.equal(parsed.bytes, 9, '字节数应记录');
});

await test('内容寻址去重：同内容重发复用落盘，索引记 dup', async () => {
  const before = (await readdir(join(ws, 'data', 'media'), { withFileTypes: true })).filter((d) => d.isDirectory()).length;
  const res = await store.ingest(ws, [{ kind: 'image', name: '又发一次.png', url: 'https://cdn/y/b.png' }]);
  assert.equal(res.saved.length, 1);
  assert.equal(res.saved[0].note, 'dup', '同内容应标记 dup');
  const idx = (await readFile(join(ws, 'data', 'media', 'index.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(idx.length, 2, '索引应追加第二条引用');
  const after = (await readdir(join(ws, 'data', 'media'), { withFileTypes: true })).filter((d) => d.isDirectory()).length;
  assert.equal(after, before, '不应新增分区目录');
});

await test('体积上限：超限拒绝入库并给出原因', async () => {
  const res = await store.ingest(ws, [{ kind: 'file', name: 'big.pdf', url: 'https://cdn/big.pdf' }]);
  assert.equal(res.saved.length, 0);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /上限/, '原因应含体积上限');
});

await test('类型白名单 + 单条上限：未开启类型与超量被跳过', async () => {
  const res = await store.ingest(ws, [
    { kind: 'video', name: 'v.mp4', url: 'https://cdn/v.mp4' },
    { kind: 'file', name: 'a.txt', url: 'https://cdn/doc1' },
    { kind: 'file', name: 'b.txt', url: 'https://cdn/doc2' },
    { kind: 'file', name: 'c.txt', url: 'https://cdn/doc3' },
  ]);
  assert.ok(res.skipped.some((s) => /类型 video/.test(s.reason)), 'video 未开启应跳过');
  assert.ok(res.skipped.some((s) => /单条消息上限/.test(s.reason)), '超量应跳过');
});

await test('下载失败与无地址：不抛错，计入 skipped', async () => {
  const res = await store.ingest(ws, [
    { kind: 'image', name: 'f.png', url: 'https://cdn/fail.png' },
    { kind: 'image', name: 'no-url.png' },
  ]);
  assert.equal(res.saved.length, 0);
  assert.equal(res.skipped.length, 2);
  assert.ok(res.skipped.some((s) => /HTTP 404/.test(s.reason)));
  assert.ok(res.skipped.some((s) => /无可用下载地址/.test(s.reason)));
});

await test('惰性 resolve：缺 url 时按需解析出地址后入库', async () => {
  let resolved = 0;
  const res = await store.ingest(ws, [{
    kind: 'file', name: 'lazy.txt', resolve: async () => { resolved++; return 'https://cdn/doc-lazy'; },
  }]);
  assert.equal(resolved, 1, 'resolve 应被调用一次');
  assert.equal(res.saved.length, 1, '解析出地址后应入库');
  assert.match(res.saved[0].file, /\.txt$/);
});

await test('文件名消毒：路径穿越与控制字符被清理', async () => {
  const res = await store.ingest(ws, [{ kind: 'file', name: '../../etc/passwd.txt', url: 'https://cdn/doc-x' }]);
  assert.equal(res.saved.length, 1);
  assert.ok(!res.saved[0].name.includes('/') && !res.saved[0].name.includes('\\'), '名字不应含路径分隔符');
  assert.ok(res.saved[0].file.startsWith('data/media/'), '落盘路径必须在 data/media 下');
});

await test('检索：按类型/日期/关键词过滤，最新在前', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const all = await store.search(ws, { limit: 50 });
  assert.ok(all.length >= 4, `索引条数应累积: ${all.length}`);
  assert.ok(all[0].ts >= all[all.length - 1].ts, '应最新在前');
  const imgs = await store.search(ws, { kind: 'image' });
  assert.ok(imgs.length >= 2 && imgs.every((r) => r.kind === 'image'), '按类型过滤');
  const byDate = await store.search(ws, { date: today });
  assert.ok(byDate.length >= 4, '按日期过滤应命中今天');
  const byQuery = await store.search(ws, { query: 'lazy' });
  assert.ok(byQuery.length === 1 && byQuery[0].name === 'lazy.txt', '按关键词过滤');
});

await test('agent 说明：给相对路径与可用操作，不泄露宿主绝对路径', async () => {
  const brief = store.briefOf(
    [{ kind: 'image', file: 'data/media/2026-09/02-101010-abcd1234.png', name: 'a.png', bytes: 2048 },
     { kind: 'record', file: 'data/media/2026-09/02-101011-bbbb2222.amr', name: 'v.amr', bytes: 5120 }],
    [{ name: 'big.pdf', reason: '超过体积上限 1KB' }],
  );
  assert.match(brief, /read_image/, '图片应提示 read_image');
  assert.match(brief, /无自动转写/, '语音应说明不能转写');
  assert.match(brief, /index\.jsonl/, '应告知检索入口');
  assert.match(brief, /未入库：big\.pdf/, '跳过项应说明');
  assert.ok(!/[A-Z]:\\/.test(brief), '不应出现 Windows 绝对路径');
});

await test('禁用开关：enabled=false 时完全不入库', async () => {
  cfg.enabled = false;
  const res = await store.ingest(ws, [{ kind: 'image', name: 'z.png', url: 'https://cdn/z.png' }]);
  assert.equal(res.saved.length, 0);
  assert.equal(res.brief, '');
  cfg.enabled = true;
});

await rm(ws, { recursive: true, force: true });

console.log(`\n媒体测试：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
