/**
 * @file test/pair-command-test.mjs
 * @description /pair（/配对、/mobile）命令单元测试：别名路由、权限控制（群聊/非管理员人格拦截）、
 *              mobileCompanion 服务探测降级、pairingInfo 契约发图与指引消息出站。
 */

import { Gateway } from '../lib/core.js';
import assert from 'node:assert/strict';

async function runPairCommandTest() {
  console.log('🚀 开始 /pair 手机配对命令单元测试...');

  // 1. Mock 适配器与环境
  let sentImages = [];
  let sentTexts = [];
  const mockAdapter = {
    kind: 'onebot11',
    async sendImage(target, imageSource) {
      sentImages.push({ target, imageSource });
      return { ok: true };
    },
    async sendText(target, text) {
      sentTexts.push({ target, text });
      return { ok: true };
    }
  };

  let mockMobileCompanion = null;
  const mockCtx = {
    get(name) {
      if (name === 'mobileCompanion') return mockMobileCompanion;
      return undefined;
    }
  };

  const mockUsers = new Map();
  const gateway = new Gateway(mockCtx, {
    adapters: {
      onebot11: {
        enabled: true,
        allowUsers: ['10001', '10002']
      }
    }
  });

  gateway.registerAdapter(mockAdapter);
  gateway.users = {
    get(chatKey) {
      return mockUsers.get(chatKey);
    },
    async ensureUser({ chatKey }) {
      return mockUsers.get(chatKey);
    }
  };

  // 用户 10001: 普通受限人格（allround, workspace-write）
  mockUsers.set('onebot11:10001', {
    chatKey: 'onebot11:10001',
    persona: 'allround',
    blocked: false
  });

  // 用户 10002: 管理员人格（admin, danger-full-access）
  mockUsers.set('onebot11:10002', {
    chatKey: 'onebot11:10002',
    persona: 'admin',
    blocked: false
  });

  let replyText = '';
  const mockReply = async (t) => { replyText = t; };

  // --- 测试 1: 群聊拦截 ---
  console.log('--- 测试 1: 群聊拦截安全测试 ---');
  replyText = '';
  await gateway.handleCommand({
    adapter: 'onebot11',
    chatId: 'group_999',
    chatKey: 'onebot11:group_999',
    userId: '10002',
    text: '/pair',
    isGroup: true,
    reply: mockReply
  });
  assert.ok(replyText.includes('不能在群聊中发送'), `期望拦截群聊调用，实际: "${replyText}"`);
  console.log('  ✅ 群聊调用成功被安全拦截');

  // --- 测试 2: 非管理员人格拦截 ---
  console.log('--- 测试 2: 非管理员人格拦截 ---');
  replyText = '';
  await gateway.handleCommand({
    adapter: 'onebot11',
    chatId: '10001',
    chatKey: 'onebot11:10001',
    userId: '10001',
    text: '/pair',
    isGroup: false,
    reply: mockReply
  });
  assert.ok(replyText.includes('仅限全局管理员使用'), `期望拦截普通人格，实际: "${replyText}"`);
  assert.ok(replyText.includes('受限'), `文案应包含受限说明，实际: "${replyText}"`);
  console.log('  ✅ 普通人格调用成功被权限拦截');

  // --- 测试 3: 未安装 mobileCompanion 插件时的提示 ---
  console.log('--- 测试 3: 未安装 dsh-mobile-companion 提示 ---');
  mockMobileCompanion = undefined;
  replyText = '';
  await gateway.handleCommand({
    adapter: 'onebot11',
    chatId: '10002',
    chatKey: 'onebot11:10002',
    userId: '10002',
    text: '/pair',
    isGroup: false,
    reply: mockReply
  });
  assert.equal(replyText, '未安装 dsh-mobile-companion 插件，请先在 DSH 插件市场中安装');
  console.log('  ✅ 未安装插件文案断言精确匹配');

  // --- 测试 4: mobileCompanion 异常处理 ---
  console.log('--- 测试 4: mobileCompanion.pairingInfo 抛错容错 ---');
  mockMobileCompanion = {
    async pairingInfo() {
      throw new Error('服务端口冲突');
    }
  };
  replyText = '';
  await gateway.handleCommand({
    adapter: 'onebot11',
    chatId: '10002',
    chatKey: 'onebot11:10002',
    userId: '10002',
    text: '/pair',
    isGroup: false,
    reply: mockReply
  });
  assert.ok(replyText.includes('获取配对信息失败'), `期望回复错误文案，实际: "${replyText}"`);
  assert.ok(replyText.includes('服务端口冲突'), `期望包含具体错误原因，实际: "${replyText}"`);
  console.log('  ✅ 异常捕获与友好文案回显通过');

  // --- 测试 5: 成功获取配对信息，发图与文字消息全量出站 ---
  console.log('--- 测试 5: 配对信息成功获取（/pair 发图 + 指引文本）---');
  const fakePngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  mockMobileCompanion = {
    async pairingInfo() {
      return {
        name: 'DSH-MainHost',
        port: 47896,
        lanUrl: 'http://192.168.1.5:47896/?token=test-secret-token',
        payload: { v: 1, host: '192.168.1.5' },
        deepLink: 'dshpair://eyJ2IjoxLCJob3N0IjoiMTkyLjE2OC4xLjUifQ',
        qrSvg: '<svg></svg>',
        qrPng: fakePngBuffer
      };
    }
  };

  sentImages = [];
  replyText = '';
  await gateway.handleCommand({
    adapter: 'onebot11',
    chatId: '10002',
    chatKey: 'onebot11:10002',
    userId: '10002',
    text: '/pair',
    isGroup: false,
    reply: mockReply
  });

  // 断言图片已发送
  assert.equal(sentImages.length, 1);
  assert.equal(sentImages[0].target.type, 'private');
  assert.equal(sentImages[0].target.id, '10002');
  assert.ok(Buffer.isBuffer(sentImages[0].imageSource));
  assert.equal(sentImages[0].imageSource, fakePngBuffer);

  // 断言附带文字消息格式
  const expectedText = '【DSH 手机配对】主机：DSH-MainHost\n' +
    '1. 手机安装 DSH 手机版后扫码配对\n' +
    '2. 或复制深链：dshpair://eyJ2IjoxLCJob3N0IjoiMTkyLjE2OC4xLjUifQ\n' +
    '3. 手机浏览器用户：打开 http://192.168.1.5:47896/?token=test-secret-token 后访问 /m/ 进入移动版\n' +
    '令牌即配对凭证，请勿转发给不信任的人。';
  assert.equal(replyText, expectedText);
  console.log('  ✅ 发送 qrPng 与指引文本精确断言通过');

  // --- 测试 6: 别名路由测试（/配对 与 /mobile）---
  console.log('--- 测试 6: 别名路由测试 (/配对, /mobile) ---');
  for (const aliasCmd of ['/配对', '/mobile']) {
    sentImages = [];
    replyText = '';
    await gateway.handleCommand({
      adapter: 'onebot11',
      chatId: '10002',
      chatKey: 'onebot11:10002',
      userId: '10002',
      text: aliasCmd,
      isGroup: false,
      reply: mockReply
    });
    assert.equal(sentImages.length, 1, `${aliasCmd} 应该成功发出图片`);
    assert.equal(replyText, expectedText, `${aliasCmd} 应该成功发出配对说明`);
  }
  console.log('  ✅ 别名 /配对、/mobile 路由与执行完全一致');

  console.log('\n🎉 /pair 手机配对命令所有测试用例通过！');
}

runPairCommandTest().catch((err) => {
  console.error('❌ /pair 测试失败:', err);
  process.exit(1);
});
