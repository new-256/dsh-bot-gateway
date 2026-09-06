/**
 * @file test/image-outbound-test.mjs
 * @description 针对图片出站发送能力的单元与集成测试：
 *   1. OneBot11 / NapCat 适配器 sendImage 协议与 base64 封装校验
 *   2. Telegram 适配器 sendImage (sendPhoto) 校验
 *   3. Core extractTurnImages 本轮图片提取、存在性校验与安全边界防护
 *   4. Core sanitizeHostPaths 宿主路径脱敏与文件名清理
 *   5. 端到端生图出站流程与失败降级回退
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createAdapter as createOneBotAdapter } from '../lib/adapters/onebot11.js';
import { createAdapter as createTgAdapter } from '../lib/adapters/telegram.js';
import { createAdapter as createFeishuAdapter } from '../lib/adapters/feishu.js';
import { createWsServer } from '../lib/util.js';
import { Gateway } from '../lib/core.js';

async function runImageOutboundTests() {
  console.log('[image-outbound-test] 🚀 开始图片识别与出站发送能力测试...\n');

  const testDir = join(tmpdir(), `bot-gateway-img-test-${Date.now()}`);
  await mkdir(testDir, { recursive: true });

  const testImgPath = join(testDir, 'sample_portrait.png');
  const dummyPngData = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await writeFile(testImgPath, dummyPngData);

  const testJpgPath = join(testDir, 'subagent_photo.jpg');
  await writeFile(testJpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]));

  try {
    // =========================================================================
    // 测试 1: OneBot11 / NapCat 适配器 sendImage (私聊 + 群聊 + base64 编码)
    // =========================================================================
    console.log('--- 测试 1: OneBot11 sendImage 协议测试 ---');
    const obPort = 19123;
    let receivedWsActions = [];

    const obMockServer = createWsServer({
      port: obPort,
      host: '127.0.0.1',
      onConnection(conn) {
        conn.send(JSON.stringify({
          post_type: 'meta_event',
          meta_event_type: 'lifecycle',
          sub_type: 'connect',
          self_id: 12345678,
        }));
      },
      onMessage(conn, data) {
        try {
          const pkg = JSON.parse(data);
          receivedWsActions.push(pkg);
          if (pkg.echo) {
            conn.send(JSON.stringify({
              status: 'ok',
              retcode: 0,
              data: { message_id: 99999 },
              echo: pkg.echo,
            }));
          }
        } catch (e) {
          console.error('Mock OneBot WS parse error:', e);
        }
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

    // 私聊发图
    const resPrivate = await obAdapter.sendImage({ type: 'private', id: '874207842' }, testImgPath);
    assert.equal(resPrivate.ok, true, '私聊发送图片应返回 ok: true');

    // 群聊发图
    const resGroup = await obAdapter.sendImage({ type: 'group', id: '99887766' }, testImgPath);
    assert.equal(resGroup.ok, true, '群聊发送图片应返回 ok: true');

    assert.equal(receivedWsActions.length >= 2, true, 'Mock WS 应收到 2 条发图请求');
    
    const privatePkg = receivedWsActions.find((p) => p.action === 'send_private_msg');
    assert.ok(privatePkg, '应包含 send_private_msg 请求');
    assert.equal(privatePkg.params.user_id, '874207842');
    assert.equal(privatePkg.params.message[0].type, 'image');
    assert.ok(privatePkg.params.message[0].data.file.startsWith('base64://'), '图片数据应为 base64:// 格式');

    const groupPkg = receivedWsActions.find((p) => p.action === 'send_group_msg');
    assert.ok(groupPkg, '应包含 send_group_msg 请求');
    assert.equal(groupPkg.params.group_id, '99887766');
    assert.equal(groupPkg.params.message[0].type, 'image');

    await obAdapter.stop();
    await obMockServer.close();
    console.log('  ✅ OneBot11 sendImage (私聊/群聊/base64编码) 测试通过！');

    // =========================================================================
    // 测试 2: Telegram 适配器 sendImage (sendPhoto multipart)
    // =========================================================================
    console.log('\n--- 测试 2: Telegram sendImage 测试 ---');
    const tgPort = 19124;
    let tgReceivedPhoto = false;

    const tgHttpServer = createServer((req, res) => {
      if (req.url.includes('/sendPhoto')) {
        tgReceivedPhoto = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 112233 } }));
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

    const resTg = await tgAdapter.sendImage({ type: 'private', id: '12345' }, testImgPath);
    assert.equal(resTg.ok, true, 'Telegram 发图应返回 ok: true');
    assert.equal(tgReceivedPhoto, true, 'Telegram Mock Server 应收到 /sendPhoto 请求');

    await tgAdapter.stop();
    await new Promise((r) => tgHttpServer.close(r));
    console.log('  ✅ Telegram sendImage 测试通过！');

    // =========================================================================
    // 测试 3: Core extractTurnImages 提取与安全校验
    // =========================================================================
    console.log('\n--- 测试 3: Core extractTurnImages 提取与安全校验 ---');
    const mockCtx = {
      on: () => () => {},
      get: () => null,
    };

    const gw = new Gateway(mockCtx, {
      tasksRoot: join(testDir, 'tasks'),
      statePath: join(testDir, 'state.json'),
    });

    // 构造模拟 Session 事件
    const mockEvents = [
      // 历史轮次事件（应被 startEventsCount 忽略）
      {
        type: 'tool/call',
        data: { name: 'read_image', arguments: { file_path: join(testDir, 'old_ignored.png') } }
      },
      // 本轮开始事件（index = 1）
      {
        type: 'tool/call',
        data: {
          name: 'read_image',
          arguments: { file_path: testImgPath }
        }
      },
      {
        type: 'tool/result',
        data: {
          message: {
            content: [
              { type: 'text', text: `<path>${testImgPath}</path>\n<type>image</type>` },
              { type: 'image', attachment: { name: 'sample_portrait.png' } }
            ]
          }
        }
      },
      {
        type: 'tool/result',
        data: {
          message: {
            content: [
              {
                type: 'text',
                text: `agy OK [status=SUCCESS]\n图片文件绝对路径：\n  ${testJpgPath}\n`
              }
            ]
          }
        }
      },
      // 恶意/越界/非法文件攻击测试
      {
        type: 'tool/call',
        data: {
          name: 'pwsh',
          arguments: { file_path: 'C:\\Windows\\System32\\cmd.exe' }
        }
      },
      {
        type: 'tool/call',
        data: {
          name: 'read_image',
          arguments: { file_path: join(testDir, 'non_existent_file.png') }
        }
      }
    ];

    const mockTask = {
      id: 'task_001',
      chatKey: 'onebot11:874207842',
      adapter: 'onebot11',
      workspaceDir: testDir,
      agent: {
        session: {
          snapshotEvents: () => mockEvents,
        }
      }
    };

    // 从 index=1（本轮起始）提取
    const extractedImages = await gw.extractTurnImages(mockTask, 1);

    assert.equal(extractedImages.length, 2, '应成功提取 2 张本轮有效图片');
    const filenames = extractedImages.map((img) => img.filename);
    assert.ok(filenames.includes('sample_portrait.png'), '应包含 sample_portrait.png');
    assert.ok(filenames.includes('subagent_photo.jpg'), '应包含 subagent_photo.jpg');
    assert.ok(!filenames.includes('old_ignored.png'), '不应包含历史轮次图片');
    assert.ok(!filenames.includes('cmd.exe'), '不应包含非图片文件');
    assert.ok(!filenames.includes('non_existent_file.png'), '不应包含不存在的文件');

    console.log('  ✅ Core extractTurnImages 准确性与安全性校验通过！');

    // 测试 3.5: 工作区 mtime 兜底扫描（subagent 生成的图片不经主会话事件 ——
    // 2026-09-06 事故：自拍写入 generated/，事件扫描漏捡，照片没发出去）
    {
      const genDir = join(testDir, 'generated');
      await mkdir(genDir, { recursive: true });
      const taskNoSession = {
        id: 'task_001b',
        chatKey: 'onebot11:874207842',
        workspaceDir: testDir,
        turnStartedAt: Date.now(),
        agent: null, // 无会话 → 纯兜底路径
      };
      await new Promise((r) => setTimeout(r, 30));
      await writeFile(join(genDir, 'selfie-night.png'), 'x'.repeat(100), 'utf8');
      await mkdir(join(testDir, 'files'), { recursive: true });
      await writeFile(join(testDir, 'files', 'doc.png'), 'x'.repeat(50), 'utf8');
      await mkdir(join(testDir, 'memes'), { recursive: true });
      await writeFile(join(testDir, 'memes', 'meme.png'), 'x'.repeat(50), 'utf8');
      const imgs35 = await gw.extractTurnImages(taskNoSession, 0);
      const names35 = imgs35.map((i) => i.filename);
      assert.ok(names35.includes('selfie-night.png'), '兜底扫描应捡到回合内新落盘的生成图');
      assert.ok(!names35.includes('doc.png'), '发件盘文件不走走图通道');
      assert.ok(!names35.includes('meme.png'), '表情包库不自动发');
      // 回合前的旧图不重发（间隔拉开超过 200ms 宽容窗）
      await new Promise((r) => setTimeout(r, 400));
      const taskNext = { ...taskNoSession, turnStartedAt: Date.now() };
      const imgs36 = await gw.extractTurnImages(taskNext, 0);
      assert.ok(!imgs36.some((i) => i.filename === 'selfie-night.png'), '上一回合的图不应重发');
    }
    console.log('  ✅ 工作区 mtime 兜底扫描（subagent 生成图/排除发件盘与表情包库）通过！');

    // =========================================================================
    // 测试 4: Core sanitizeHostPaths 宿主路径脱敏
    // =========================================================================
    console.log('\n--- 测试 4: Core sanitizeHostPaths 宿主路径脱敏 ---');
    const rawText = `给你生成好啦～一张自然优雅的室内人像 😊

- **文件位置**：\`C:\\Users\\lcl\\AppData\\Roaming\\DSH Desktop\\dsh-home\\bot-gateway\\users\\onebot11-874207842\\sample_portrait.png\`
- **规格**：896×1200 px

另外还参考了 \`C:\\Users\\lcl\\.gemini\\antigravity-cli\\scratch\\subagent_photo.jpg\` 文件。`;

    const sanitized = gw.sanitizeHostPaths(rawText, testDir, extractedImages);

    assert.ok(!sanitized.includes('C:\\Users\\lcl'), '不应包含 C:\\Users\\lcl 宿主绝对路径');
    assert.ok(!sanitized.includes('AppData\\Roaming'), '不应包含 AppData\\Roaming 内部路径');
    assert.ok(sanitized.includes('sample_portrait.png'), '应保留图片文件名 sample_portrait.png');
    assert.ok(sanitized.includes('subagent_photo.jpg'), '应保留图片文件名 subagent_photo.jpg');
    assert.ok(sanitized.includes('- **保存文件**：`sample_portrait.png`'), '路径前缀标签应优化为保存文件');

    console.log('  ✅ Core sanitizeHostPaths 宿主路径脱敏通过！');

    // =========================================================================
    // 测试 5: 渠道不支持图片时的优雅降级回退
    // =========================================================================
    console.log('\n--- 测试 5: 渠道不支持发图时的降级提示 ---');
    const feishuAdapter = createFeishuAdapter('feishu', { enabled: true }, {
      log: { info: () => {}, warn: () => {}, error: () => {} },
      core: {},
      config: {},
    });

    const resFs = await feishuAdapter.sendImage({ type: 'private', id: 'user_1' }, testImgPath);
    assert.equal(resFs.ok, false, '未支持发图渠道应返回 ok: false');

    console.log('  ✅ 降级保护测试通过！');

    console.log('\n🎉 所有图片出站识别、发送、脱敏与测试用例全部通过！');

  } finally {
    try { await rm(testDir, { recursive: true, force: true }); } catch {}
  }
}

runImageOutboundTests().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});
