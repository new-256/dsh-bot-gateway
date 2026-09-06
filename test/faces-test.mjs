/**
 * @file test/faces-test.mjs
 * @description QQ 原生小黄脸（face 段）支持测试：
 *   1. faces.js 表与解析：名称→id、别名、混合段落流、未识别保字面量、剥离
 *   2. onebot11 sendText：[表情:x] → 混合消息段（text+face 内联）、纯表情、
 *      未识别字面量保留、长文切块保持顺序、face 入站回显
 */

import assert from 'node:assert/strict';
import { createAdapter as createOneBotAdapter } from '../lib/adapters/onebot11.js';
import { createWsServer } from '../lib/util.js';
import { FACE_BY_NAME, FACE_BY_ID, parseFaceMarkers, stripFaceMarkers, faceIdToMarker } from '../lib/faces.js';

async function runFacesTests() {
  console.log('[faces-test] 开始 QQ 原生表情测试...\n');

  // =========================================================================
  // 测试 1: faces.js 表与解析
  // =========================================================================
  console.log('--- 测试 1: 表与标记解析 ---');
  // QFace 真值（NapCat napcat.mjs 内嵌表，2026-09-06）：
  // OneBot face id = QSid；经典名大面积错位已修正（拥抱 78→49 事故）
  assert.equal(FACE_BY_NAME.get('呲牙'), 13, '呲牙应为 13');
  assert.equal(FACE_BY_NAME.get('流泪'), 5, '流泪应为 5');
  assert.equal(FACE_BY_NAME.get('拥抱'), 49, '拥抱应为 49（QSid 真值，78 是握手）');
  assert.equal(FACE_BY_NAME.get('微笑'), 14, '微笑应为 14（0 是惊讶，经典表互换）');
  assert.equal(FACE_BY_NAME.get('挥手'), 129, '挥手应为 129（99 是鼓掌）');
  assert.equal(FACE_BY_NAME.get('贴贴'), 350, '新表情 贴贴 350');
  assert.equal(FACE_BY_NAME.get('ok'), 124, 'ok 应为 124（大小写不敏感）');
  assert.equal(FACE_BY_NAME.get('强'), 76, '死名 强 → 赞(76)');
  assert.equal(FACE_BY_NAME.get('礼物'), 319, '死名 礼物 → 比心(319)');
  assert.equal(FACE_BY_NAME.get('哈哈'), 20, '别名 哈哈→偷笑(20)');
  assert.equal(FACE_BY_ID.get(13), '呲牙', 'id 13 → 呲牙');
  assert.equal(FACE_BY_ID.get(49), '拥抱', 'id 49 → 拥抱（入站真名）');
  assert.equal(FACE_BY_ID.get(78), '握手', 'id 78 → 握手');
  assert.equal(FACE_BY_ID.get(222), '抱抱', 'id 222 → 抱抱（新表情入站可读）');

  // 混合文本 → 段落流
  const r1 = parseFaceMarkers('好嘞[表情:呲牙]明天说');
  assert.equal(r1.faces, 1);
  assert.deepEqual(
    r1.segments.map((s) => (s.type === 'face' ? `face:${s.id}` : `text:${s.text}`)),
    ['text:好嘞', 'face:13', 'text:明天说'],
    '文字与表情应按顺序内联'
  );

  // 英文前缀 + 大写
  const r2 = parseFaceMarkers('ok[face:OK]');
  assert.equal(r2.faces, 1);
  assert.equal(r2.segments[1].id, 124);

  // 未识别 → 字面量保留
  const r3 = parseFaceMarkers('看看[表情:滑稽]吧');
  assert.equal(r3.faces, 0);
  assert.equal(r3.segments.length, 1);
  assert.equal(r3.segments[0].text, '看看[表情:滑稽]吧');

  // 纯表情
  const r4 = parseFaceMarkers('[表情:再见]');
  assert.deepEqual(r4.segments, [{ type: 'face', id: 39, name: '再见' }]);

  // 多表情连续
  const r5 = parseFaceMarkers('[表情:呲牙][表情:流泪]');
  assert.equal(r5.faces, 2);
  assert.equal(r5.segments.length, 2);

  // 剥离
  assert.equal(stripFaceMarkers('好[表情:呲牙]的[face:OK]'), '好的');

  // id 回显
  assert.equal(faceIdToMarker(13), '[表情:呲牙]');
  assert.equal(faceIdToMarker(99999), '[表情:#99999]');

  // 出站白名单只含 QFace 表内 id（真值表 329 项；出站 102 项必须全部来自其中）
  const VALID_IDS = new Set([...FACE_BY_ID.keys()]);
  for (const [name, id] of FACE_BY_NAME) {
    assert.ok(VALID_IDS.has(id), `出站表泄漏非 QFace id：${name}→${id}`);
  }
  console.log(`  出站 ${FACE_BY_NAME.size} 名 / 入站 ${FACE_BY_ID.size} id（QFace 真值）`);
  console.log('  ✅ 表/别名/内联解析/字面量回退/剥离/回显/QFace 真值校验 通过！');

  // =========================================================================
  // 测试 2: onebot11 sendText 混合消息段
  // =========================================================================
  console.log('\n--- 测试 2: onebot11 sendText 表情渲染 ---');
  const obPort = 19233;
  const received = [];
  let rejectFaces = false; // 模拟 NapCat 拒发含 face 的消息（不支持的ID）

  const mockServer = createWsServer({
    port: obPort,
    host: '127.0.0.1',
    onConnection(conn) {
      conn.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 12345678 }));
    },
    onMessage(conn, data) {
      try {
        const pkg = JSON.parse(data);
        received.push(pkg);
        if (pkg.echo) {
          const hasFace = Array.isArray(pkg.params?.message) && pkg.params.message.some((s) => s.type === 'face');
          if (rejectFaces && hasFace) {
            conn.send(JSON.stringify({ status: 'failed', retcode: 1200, message: '不支持的ID', echo: pkg.echo }));
          } else {
            conn.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: pkg.echo }));
          }
        }
      } catch {}
    },
  });

  const obAdapter = createOneBotAdapter('onebot11', {
    enabled: true,
    mode: 'forward-ws',
    url: `ws://127.0.0.1:${obPort}`,
    selfId: '12345678',
  }, {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    core: {},
    config: { replyChunkChars: 100 }, // 小阈值便于测切块
  });

  await obAdapter.start();
  await new Promise((r) => setTimeout(r, 200));

  // 2.1 混合内联
  await obAdapter.sendText({ type: 'private', id: '874207842' }, '好嘞[表情:呲牙]明天说');
  const m1 = received.find((p) => p.action === 'send_private_msg');
  assert.ok(m1, '应收到 send_private_msg');
  assert.deepEqual(
    m1.params.message.map((s) => `${s.type}:${s.type === 'face' ? s.data.id : s.data.text}`),
    ['text:好嘞', 'face:13', 'text:明天说'],
    '消息段应为 text+face+text 内联'
  );

  // 2.2 纯表情
  received.length = 0;
  await obAdapter.sendText({ type: 'private', id: '874207842' }, '[表情:再见]');
  const m2 = received.find((p) => p.action === 'send_private_msg');
  assert.deepEqual(m2.params.message, [{ type: 'face', data: { id: 39 } }], '纯表情应为单 face 段');

  // 2.3 未识别名称 → 字面量
  received.length = 0;
  await obAdapter.sendText({ type: 'private', id: '874207842' }, '看看[表情:滑稽]吧');
  const m3 = received.find((p) => p.action === 'send_private_msg');
  assert.equal(m3.params.message.length, 1);
  assert.equal(m3.params.message[0].data.text, '看看[表情:滑稽]吧', '未识别名称应保持字面量');

  // 2.4 长文切块 + 表情顺序保持（阈值 100 字）
  received.length = 0;
  const longA = '甲'.repeat(80);
  const longB = '乙'.repeat(80);
  await obAdapter.sendText({ type: 'private', id: '874207842' }, `${longA}[表情:呲牙]${longB}`);
  const msgs = received.filter((p) => p.action === 'send_private_msg');
  assert.ok(msgs.length >= 2, `长文应切成多条消息（实际 ${msgs.length}）`);
  const allTexts = msgs.flatMap((m) => m.params.message.filter((s) => s.type === 'text').map((s) => s.data.text)).join('');
  assert.equal(allTexts, longA + longB, '切块不应丢字');
  const faceCount = msgs.reduce((n, m) => n + m.params.message.filter((s) => s.type === 'face').length, 0);
  assert.equal(faceCount, 1, '表情恰好一次');

  // 2.5 face 发送被拒 → 剥掉 face 重发纯文本（丢表情保内容）
  received.length = 0;
  rejectFaces = true;
  await obAdapter.sendText({ type: 'private', id: '874207842' }, '好嘞[表情:呲牙]明天说');
  const faceMsgs = received.filter((p) => p.action === 'send_private_msg');
  assert.equal(faceMsgs.length, 2, `拒发 face 后应重发纯文本（实际 ${faceMsgs.length} 条）`);
  assert.ok(faceMsgs[0].params.message.some((s) => s.type === 'face'), '首条含 face');
  assert.ok(!faceMsgs[1].params.message.some((s) => s.type === 'face'), '重发条不应含 face');
  assert.equal(
    faceMsgs[1].params.message.map((s) => s.data.text).join(''),
    '好嘞明天说',
    '重发条文字完整'
  );
  rejectFaces = false;

  // 2.6 入站 face 段回显（handleOneBotEvent 不直接暴露，经 sendText 侧验证 faceIdToMarker 已在测试 1 覆盖；
  //     这里用 adapter 内部行为：构造 face 消息事件推给 mock 服务不可行（我们是客户端），
  //     入站回显由 extractMessageText 处理，以单元方式间接断言）
  // （extractMessageText 为模块内函数，此处通过 lib/faces.js 的 faceIdToMarker 已验证映射正确性）

  await obAdapter.stop();
  await mockServer.close();
  console.log('  ✅ 混合内联/纯表情/字面量/切块保序 通过！');

  console.log('\n所有 QQ 原生表情测试通过！');
}

runFacesTests().catch((err) => {
  console.error('测试失败:', err);
  process.exit(1);
});
