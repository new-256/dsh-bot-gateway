/**
 * @file test/file-outbound-test.mjs
 * @description 文件出站（发件盘 files/ → 附件发送）测试：
 *   1. OneBot11 sendFile：upload_private_file / upload_group_file 协议与 base64 封装
 *   2. Telegram sendFile（sendDocument multipart）
 *   3. 未支持渠道降级（feishu 存根 ok:false）
 *   4. Core extractTurnFiles：发件盘提取 / mtime 本轮过滤 / 记忆文件天然隔离 / 限额
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createAdapter as createOneBotAdapter } from '../lib/adapters/onebot11.js';
import { createAdapter as createTgAdapter } from '../lib/adapters/telegram.js';
import { buildRulebook } from '../lib/rulebook.js?v=11';
import { createAdapter as createFeishuAdapter } from '../lib/adapters/feishu.js';
import { createWsServer } from '../lib/util.js';
import { Gateway } from '../lib/core.js';

async function runFileOutboundTests() {
  console.log('[file-outbound-test] 开始文件出站能力测试...\n');

  const testDir = join(tmpdir(), `bot-gateway-file-test-${Date.now()}`);
  await mkdir(testDir, { recursive: true });

  const docPath = join(testDir, 'files', '考试真题.md');
  await mkdir(join(testDir, 'files'), { recursive: true });
  await writeFile(docPath, '# 真题\n1. 测试题（答案：A）\n'.repeat(50), 'utf8');

  try {
    // =========================================================================
    // 测试 1: OneBot11 sendFile (upload_private_file / upload_group_file)
    // =========================================================================
    console.log('--- 测试 1: OneBot11 sendFile 协议 ---');
    const obPort = 19223;
    const receivedWsActions = [];

    const obMockServer = createWsServer({
      port: obPort,
      host: '127.0.0.1',
      onConnection(conn) {
        conn.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 12345678 }));
      },
      onMessage(conn, data) {
        try {
          const pkg = JSON.parse(data);
          receivedWsActions.push(pkg);
          if (pkg.echo) {
            conn.send(JSON.stringify({ status: 'ok', retcode: 0, data: { file_id: 'mock-file-id' }, echo: pkg.echo }));
          }
        } catch (e) { console.error('Mock WS parse error:', e); }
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
      config: {},
    });

    await obAdapter.start();
    await new Promise((r) => setTimeout(r, 200));

    const resPrivate = await obAdapter.sendFile({ type: 'private', id: '874207842' }, docPath);
    assert.equal(resPrivate.ok, true, '私聊发送文件应返回 ok: true');

    const resGroup = await obAdapter.sendFile({ type: 'group', id: '99887766' }, docPath);
    assert.equal(resGroup.ok, true, '群聊发送文件应返回 ok: true');

    const privatePkg = receivedWsActions.find((p) => p.action === 'upload_private_file');
    assert.ok(privatePkg, '应包含 upload_private_file 请求');
    assert.equal(privatePkg.params.user_id, '874207842');
    assert.ok(privatePkg.params.file.startsWith('base64://'), '文件数据应为 base64:// 格式');
    assert.equal(privatePkg.params.name, '考试真题.md', '应带原文件名');

    const groupPkg = receivedWsActions.find((p) => p.action === 'upload_group_file');
    assert.ok(groupPkg, '应包含 upload_group_file 请求');
    assert.equal(groupPkg.params.group_id, '99887766');
    assert.ok(groupPkg.params.file.startsWith('base64://'), '群聊文件数据应为 base64:// 格式');

    // 名称覆盖
    const resNamed = await obAdapter.sendFile({ type: 'private', id: '874207842' }, docPath, { name: '自定义名.md' });
    assert.equal(resNamed.ok, true, '自定义名称发送应成功');
    const namedPkg = receivedWsActions.filter((p) => p.action === 'upload_private_file').pop();
    assert.equal(namedPkg.params.name, '自定义名.md', '应使用自定义名称');

    await obAdapter.stop();
    await obMockServer.close();
    console.log('  ✅ OneBot11 sendFile (私聊/群聊/base64/自定义名) 通过！');

    // =========================================================================
    // 测试 2: Telegram sendFile (sendDocument)
    // =========================================================================
    console.log('\n--- 测试 2: Telegram sendFile ---');
    const tgPort = 19224;
    let tgReceivedDoc = false;

    const tgHttpServer = createServer((req, res) => {
      if (req.url.includes('/sendDocument')) {
        tgReceivedDoc = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 445566 } }));
        return;
      }
      if (req.url.includes('/getMe')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 999, username: 'test_tg_bot' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => tgHttpServer.listen(tgPort, '127.0.0.1', r));

    const tgAdapter = createTgAdapter('telegram', {
      enabled: true,
      token: 'mock_tg_token',
      apiBase: `http://127.0.0.1:${tgPort}`,
    }, {
      log: { info: () => {}, warn: () => {}, error: () => {} },
      core: {},
      config: {},
    });

    const resTg = await tgAdapter.sendFile({ type: 'private', id: '12345' }, docPath);
    assert.equal(resTg.ok, true, 'Telegram 发文件应返回 ok: true');
    assert.equal(tgReceivedDoc, true, 'Telegram Mock Server 应收到 /sendDocument 请求');

    await tgAdapter.stop();
    await new Promise((r) => tgHttpServer.close(r));
    console.log('  ✅ Telegram sendFile 通过！');

    // =========================================================================
    // 测试 3: 未支持渠道降级
    // =========================================================================
    console.log('\n--- 测试 3: 未支持渠道降级 ---');
    const feishuAdapter = createFeishuAdapter('feishu', { enabled: true }, {
      log: { info: () => {}, warn: () => {}, error: () => {} },
      core: {},
      config: {},
    });
    const resFs = await feishuAdapter.sendFile({ type: 'private', id: 'user_1' }, docPath);
    assert.equal(resFs.ok, false, '未支持发文件渠道应返回 ok: false');
    console.log('  ✅ 降级保护通过！');

    // =========================================================================
    // 测试 4: Core extractTurnFiles 发件盘提取
    // =========================================================================
    console.log('\n--- 测试 4: Core extractTurnFiles 发件盘提取 ---');
    const mockCtx = { on: () => () => {}, get: () => null };
    const gw = new Gateway(mockCtx, {
      tasksRoot: join(testDir, 'tasks'),
      statePath: join(testDir, 'state.json'),
    });

    // 旧文件（早于回合开始但未入台账 —— 后台 subagent 提前落盘场景，台账语义下应发送）
    const oldFile = join(testDir, 'files', '旧文件.md');
    await writeFile(oldFile, 'old', 'utf8');
    await new Promise((r) => setTimeout(r, 50));

    // 本轮新写入：根目录 + 子目录
    await writeFile(join(testDir, 'files', '报告.pdf'), 'fake-pdf-content', 'utf8');
    await mkdir(join(testDir, 'files', '科目一'), { recursive: true });
    await writeFile(join(testDir, 'files', '科目一', '真题.docx'), 'fake-docx', 'utf8');

    // 记忆文件（不在发件盘，天然隔离）
    await mkdir(join(testDir, 'soul'), { recursive: true });
    await writeFile(join(testDir, 'soul', 'soul.md'), 'memory', 'utf8');
    await writeFile(join(testDir, 'PROFILE.md'), 'profile', 'utf8');

    const mockTask = {
      id: 'task_f',
      chatKey: 'onebot11:874207842',
      workspaceDir: testDir,
      turnStartedAt: Date.now(),
    };
    gw.chats.set('onebot11:874207842', { activeTaskId: null, sentFiles: {}, workspaceDir: testDir });

    const { sendable: files, skipped } = await gw.extractTurnFiles(mockTask);
    const names = files.map((f) => f.filename);

    assert.ok(names.includes('报告.pdf'), '应包含本轮新写入的报告.pdf');
    assert.ok(names.includes('真题.docx'), '应包含子目录新写入的真题.docx');
    assert.ok(names.includes('旧文件.md'), '台账语义：回合前落盘但未发过的旧文件也应发送（后台提前完成场景）');
    assert.ok(!names.includes('soul.md') && !names.includes('PROFILE.md'), '记忆文件不应被提取');
    assert.equal(files[0].mtime, Math.min(...files.map((f) => f.mtime)), '按写入时间排序（最旧在前）');
    assert.ok(files.every((f) => f.path.includes(join(testDir, 'files'))), '所有路径都在发件盘内');
    assert.equal(skipped.length, 0, '正常场景不应有 skipped');

    // 台账：登记后不再发；改写后（mtime 变化）重发
    for (const f of files) gw.markFileSent(mockTask, f);
    const afterMark = await gw.extractTurnFiles(mockTask);
    assert.equal(afterMark.sendable.length, 0, '已登记台账的文件不应重发');
    await writeFile(join(testDir, 'files', '报告.pdf'), 'fake-pdf-v2', 'utf8');
    const afterRewrite = await gw.extractTurnFiles(mockTask);
    assert.deepEqual(afterRewrite.sendable.map((f) => f.filename), ['报告.pdf'], '改写后的文件应重新发送');
    gw.markFileSent(mockTask, afterRewrite.sendable[0]);

    // 陈年旧档（mtime 超过 freshMs）不自动发
    await writeFile(join(testDir, 'files', '陈年.bin'), 'stale-data', 'utf8');
    await new Promise((r) => setTimeout(r, 60));
    const staleScan = await gw.extractTurnFiles(mockTask, { freshMs: 30 });
    assert.ok(staleScan.sendable.every((f) => f.filename !== '陈年.bin'), '超过新鲜期的档案不应自动发送');

    // 超限文件（maxBytes 参数注入小阈值模拟 20MB 上限）
    const bigFile = join(testDir, 'files', '超大文件.bin');
    await writeFile(bigFile, 'x'.repeat(200), 'utf8');
    const { sendable: smallOnly, skipped: bigSkipped } = await gw.extractTurnFiles(mockTask, { maxBytes: 100 });
    assert.ok(smallOnly.every((f) => f.size <= 100), '超限文件不进 sendable');
    assert.ok(bigSkipped.some((f) => f.filename === '超大文件.bin' && f.reason === 'oversize'), '超限文件进 skipped 且带 oversize 原因');

    // 超额文件（maxCount 注入小阈值模拟 5 个上限）
    const totalSendable = (await gw.extractTurnFiles(mockTask)).sendable.length;
    const { sendable: capped, skipped: countSkipped } = await gw.extractTurnFiles(mockTask, { maxCount: 2 });
    assert.equal(capped.length, Math.min(2, totalSendable), '超额时只发 maxCount 个');
    assert.equal(countSkipped.filter((f) => f.reason === 'count').length, Math.max(0, totalSendable - 2), '剩余文件进 skipped 且带 count 原因');

    // 无发件盘 → 空结构
    const emptyDir = join(testDir, 'no-tray-ws');
    await mkdir(emptyDir, { recursive: true });
    const noFiles = await gw.extractTurnFiles({ workspaceDir: emptyDir, turnStartedAt: Date.now() });
    assert.equal(noFiles.sendable.length, 0, '无发件盘应返回空 sendable');
    assert.equal(noFiles.skipped.length, 0, '无发件盘应返回空 skipped');

    // 发件盘说明与大小上限在规则手册（AGENTS.md 内容源），前言不再携带静态规则
    const rb = buildRulebook();
    assert.ok(rb.includes('files/'), '规则手册应包含 files/ 发件盘说明');
    assert.ok(rb.includes('20MB'), '规则手册应包含 20MB 大小上限说明');
    assert.ok(rb.includes('不要把长文档内容整段糊进聊天里'), '规则手册应禁止长文糊屏');
    const preSlim = await gw.buildTurnPreamble('onebot11:874207842');
    assert.ok(!preSlim.includes('files/'), '前言不应再含静态发件盘说明');

    // 标注交付机制：parseFileMarkers / matchMarkedFiles / pendingTrayFiles / 前言注入
    const mk1 = gw.parseFileMarkers('明早给你\n\n[发文件:报告.pdf]');
    assert.deepEqual(mk1.names, ['报告.pdf'], '标注应解析出文件名');
    assert.equal(mk1.text, '明早给你', '标注剥离后正文干净');
    const mk2 = gw.parseFileMarkers('[发文件:报告.pdf]和[发文件: 科目一真题]都发你');
    assert.deepEqual(mk2.names, ['报告.pdf', '科目一真题'], '多条标注全解析');
    assert.equal(mk2.text, '和都发你', '剥离后正文拼接正确');
    const mk3 = gw.parseFileMarkers('没有任何标注的普通回复');
    assert.equal(mk3.names.length, 0, '无标注不动原文');
    assert.equal(mk3.text, '没有任何标注的普通回复');

    const deferredList = [
      { path: 'C:\\a\\报告.pdf', filename: '报告.pdf', mtime: 1 },
      { path: 'C:\\a\\科目一真题.docx', filename: '科目一真题.docx', mtime: 2 },
    ];
    assert.equal(gw.matchMarkedFiles(['真题'], deferredList).length, 1, '主干包含可匹配');
    assert.equal(gw.matchMarkedFiles(['报告'], deferredList)[0].filename, '报告.pdf', '文件名包含可匹配');
    assert.equal(gw.matchMarkedFiles(['报告.pdf', '报告'], deferredList).length, 1, '一标注只吃一个文件');
    assert.equal(gw.matchMarkedFiles(['不存在的东西'], deferredList).length, 0, '无匹配返回空');
    assert.equal(gw.matchMarkedFiles([], deferredList).length, 0, '空标注返回空');

    // 待发清单（真超限 21MB 文件未登记未标注 → 在清单里且标 oversize）
    await writeFile(join(testDir, 'files', '真超大.zip'), Buffer.alloc(21 * 1024 * 1024));
    const pend = await gw.pendingTrayFiles('onebot11:874207842');
    assert.ok(pend.some((f) => f.filename === '真超大.zip' && f.oversize), '清单应含未发送的超限文件并标记 oversize');
    assert.ok(pend.some((f) => f.filename === '超大文件.bin' && !f.oversize), '未发送的普通文件在清单且不标 oversize');
    assert.ok(!pend.some((f) => f.filename === '报告.pdf'), '已登记台账的文件不在待发清单');
    // 逐轮轻量简报（runTurn 注入）+ 交付守则在规则手册
    const brief = await gw.pendingTrayBrief('onebot11:874207842');
    assert.ok(brief.startsWith('（待发文件：'), '简报格式: ' + brief.slice(0, 40));
    assert.ok(brief.includes('真超大.zip（超20MB发不出）'), '简报应含超限标注');
    assert.ok(brief.includes('[发文件:文件名]'), '简报应含标注语法提示');
    assert.ok(rb.includes('[发文件:文件名]') && rb.includes('感情升温'), '规则手册应含完整交付守则');
    assert.equal(await gw.pendingTrayBrief('no-such-chat'), '', '无待发时简报为空');

    console.log('  ✅ extractTurnFiles (提取/台账/标注交付/待发清单/简报/记忆隔离/排序/超限/超额) 通过！');

    console.log('\n所有文件出站测试通过！');
  } finally {
    try { await rm(testDir, { recursive: true, force: true }); } catch {}
  }
}

runFileOutboundTests().catch((err) => {
  console.error('测试失败:', err);
  process.exit(1);
});
