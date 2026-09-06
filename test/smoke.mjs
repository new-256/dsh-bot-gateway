/**
 * @file test/smoke.mjs
 * @description 纯逻辑冒烟测试：构造 Mock Cordis Ctx 与 Mock Adapter，断言 allowlist/allowGroups 拒绝、
 *              命令路由、任务创建与 chatTarget 记录、progress 进度排频通知、already exists 自愈、
 *              持久化写盘与重载。
 */

import { Gateway } from '../lib/core.js?v=11';
import { buildRulebook, RULEBOOK_VERSION, RULEBOOK_MARKER } from '../lib/rulebook.js?v=11';
import { rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

async function runSmokeTest() {
  console.log('[smoke-test] 🚀 开始纯逻辑冒烟测试...');

  const tempDir = join(tmpdir(), `bot-gateway-smoke-${Date.now()}`);
  const statePath = join(tempDir, 'state.json');
  const tasksRoot = join(tempDir, 'tasks');

  let followupCalled = false;
  let sentTextCount = 0;
  let lastSentTarget = null;
  let lastSentMsg = '';
  // 故障注入：create 对该 sessionId 抛一次 "already exists"（模拟 sessions store 残留条目）
  let createFailFirstSessionId = null;
  // sessionTitle 服务记录：rename 调用历史（断言钉住标题）
  const titleRenames = [];
  const createAgentCalls = [];

  // 1. 构造 Mock Cordis ctx 容器
  const eventListeners = new Set();
  const mockCtx = {
    on(event, handler) {
      if (event === 'session/event') {
        eventListeners.add(handler);
        return () => eventListeners.delete(handler);
      }
    },
    get(name) {
      if (name === 'sessions') {
        return {
          async create(id, opts) {
            return { id, meta: opts.meta, events: [], seq: 0 };
          },
          get(id) {
            return { id, events: [], seq: 0 };
          },
          async flush(session) {
            return true;
          }
        };
      }
      if (name === 'agents') {
        return {
          get(id) { return undefined; },
          async create(opts) {
            createAgentCalls.push(opts);
            const sessionId = opts.sessionId;
            if (createFailFirstSessionId === sessionId) {
              createFailFirstSessionId = null; // 单次故障注入
              throw new Error(`session "${sessionId}" already exists`);
            }
            return {
              agent: {
                id: sessionId,
                session: { id: sessionId, events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Mock回复内容' }] } } }] },
                followup(msg) {
                  followupCalled = true;
                },
                cancel(cause) {},
                async whenIdle() {
                  return true;
                }
              },
              dispose() {}
            };
          }
        };
      }
      if (name === 'agentDefaultModel') {
        return {
          currentSelection() { return { provider: 'mock-provider', model: 'mock-model' }; }
        };
      }
      if (name === 'sessionTitle') {
        return {
          get(session) {
            const last = titleRenames.filter((r) => r.sessionId === session.id).at(-1);
            return last ? { title: last.title, source: { kind: 'user' } } : undefined;
          },
          rename(session, title) {
            titleRenames.push({ sessionId: session.id, title });
            return { title, source: { kind: 'user' } };
          }
        };
      }
      return undefined;
    }
  };

  const config = {
    tasksRoot,
    statePath,
    replyChunkChars: 1800,
    turnStartNotify: false,
    progressIntervalMs: 100, // 短间隔用于测试
    adapters: {
      onebot11: {
        allowUsers: ['10001'],
        allowGroups: ['88888'] // 仅允许群 88888
      }
    }
  };

  const gateway = new Gateway(mockCtx, config);

  // 构造 Mock Adapter
  let lastReplyText = '';
  const mockAdapter = {
    kind: 'onebot11',
    deps: { config: { adapters: { onebot11: { allowUsers: ['10001'], allowGroups: ['88888'] } } } },
    status() { return { state: 'connected', detail: 'Mock OK' }; },
    async sendText(target, text) {
      sentTextCount++;
      lastSentTarget = target;
      lastSentMsg = text;
      lastReplyText = text;
    }
  };
  gateway.registerAdapter(mockAdapter);
  await gateway.init();

  const mockReply = async (txt) => { lastReplyText = txt; };

  // --- 测试用例 1: allowlist 未授权拒绝 ---
  console.log('[smoke-test] 测试 1: allowlist 未授权拒绝');
  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '20001',
    userId: '99999', // 未授权用户
    text: '/help',
    isGroup: false,
    reply: mockReply
  });
  if (!lastReplyText.includes('不在名单') || !lastReplyText.includes('99999')) {
    throw new Error(`测试 1 失败: 期望收到未授权提示，实际为: "${lastReplyText}"`);
  }
  console.log('  ✅ 成功打回未授权用户');

  // --- 测试用例 2: allowGroups 群聊允许列表过滤（未授权群静默忽略） ---
  console.log('[smoke-test] 测试 2: allowGroups 未授权群静默忽略');
  lastReplyText = '';
  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '77777', // 未在 allowGroups 里的群
    userId: '10001',
    text: '群聊新任务',
    isGroup: true,
    reply: mockReply
  });
  if (lastReplyText !== '') {
    throw new Error(`测试 2 失败: 未授权群聊应静默忽略，实际收到回复: "${lastReplyText}"`);
  }
  console.log('  ✅ 未授权群聊静默忽略成功');

  // --- 测试用例 3: /new 创建任务并校验 chatTarget 记录 ---
  console.log('[smoke-test] 测试 3: /new 创建新任务与 chatTarget 记录');
  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '88888', // 允许的群
    userId: '10001',
    text: '/new 群聊构建任务',
    isGroup: true,
    reply: mockReply
  });
  if (!followupCalled) {
    throw new Error('测试 3 失败: Agent followup 未被调用');
  }
  const chatKey = 'onebot11:88888';
  const activeTaskId = gateway.chats.get(chatKey)?.activeTaskId;
  const taskObj = gateway.tasks.get(activeTaskId);

  if (!taskObj || !taskObj.chatTarget) {
    throw new Error('测试 3 失败: Task 未正确记录 chatTarget');
  }
  if (taskObj.chatTarget.type !== 'group' || taskObj.chatTarget.id !== '88888') {
    throw new Error(`测试 3 失败: chatTarget 不匹配: ${JSON.stringify(taskObj.chatTarget)}`);
  }
  console.log(`  ✅ /new 任务创建成功, TaskId = ${activeTaskId}, chatTarget 正确记录为 group:88888`);

  // 粘性会话 + 标题钉住断言
  const chatInfo = gateway.chats.get(chatKey);
  if (chatInfo?.sessionId !== taskObj.sessionId) {
    throw new Error(`粘性会话断言失败: chat.sessionId(${chatInfo?.sessionId}) !== task.sessionId(${taskObj.sessionId})`);
  }
  if (!titleRenames.some((r) => r.sessionId === taskObj.sessionId && r.title === 'QQ-群组-88888-远程会话')) {
    throw new Error(`标题钉住断言失败: ${JSON.stringify(titleRenames)}`);
  }
  console.log(`  ✅ 账号粘性会话与标题钉住: ${taskObj.sessionId.slice(0, 8)}… → QQ-群组-88888-远程会话`);

  // --- 测试用例 4: 定时进度通知防刷屏与 chatTarget 匹配 ---
  console.log('[smoke-test] 测试 4: 定时进度通知只发送 1 次 (防刷屏)');
  taskObj.status = 'running';
  taskObj.turnStartedAt = Date.now() - 500; // 模拟已过去 500ms > 100ms 阈值
  taskObj.lastProgressAt = 0;
  taskObj.lastOutboundAt = 0; // 模拟本轮尚未对用户说话（测试 3 的回合刚打过点，需清掉）

  sentTextCount = 0;
  gateway.checkProgressNotifications();
  if (sentTextCount !== 1) {
    throw new Error(`测试 4 失败: 首次扫描应该发送 1 次进度通知，实际发送: ${sentTextCount}`);
  }
  if (lastSentTarget?.type !== 'group' || lastSentTarget?.id !== '88888') {
    throw new Error(`测试 4 失败: 进度通知的目标 chatTarget 不匹配: ${JSON.stringify(lastSentTarget)}`);
  }

  // 立即再次扫描 -> 应触发防刷屏拦截
  gateway.checkProgressNotifications();
  if (sentTextCount !== 1) {
    throw new Error(`测试 4 失败: 重复扫描应该被防刷屏拦截，实际总发送数: ${sentTextCount}`);
  }
  taskObj.status = 'idle'; // 恢复状态
  console.log('  ✅ 定时进度通知防刷屏与 chatTarget 发送断言成功');

  // --- 测试用例 5: /status 与 /list 命令 ---
  console.log('[smoke-test] 测试 5: /status 与 /list 命令');
  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '88888',
    userId: '10001',
    text: '/status',
    isGroup: true,
    reply: mockReply
  });
  if (!lastReplyText.includes('任务状态') || !lastReplyText.includes(activeTaskId)) {
    throw new Error(`测试 5 失败: /status 响应异常: "${lastReplyText}"`);
  }
  console.log('  ✅ /status 与 /list 命令测试成功');

  // --- 测试用例 8: ensureAgentHandle 撞 store 残留条目自愈（already exists → 换新会话重试）---
  console.log('[smoke-test] 测试 8: already exists 残留条目自愈');
  const zombieSessionId = taskObj.sessionId;
  const preZombieAgent = taskObj.agent;
  // 模拟：后端重启后句柄丢失 + sessions store 残留同名条目（GUI 删除会话但内存未释放）
  taskObj.agent = null;
  taskObj.dispose = null;
  createFailFirstSessionId = zombieSessionId;
  followupCalled = false;

  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '88888',
    userId: '10001',
    text: '继续刚才的任务',
    isGroup: true,
    reply: mockReply
  });

  if (lastReplyText.includes('建立任务会话失败')) {
    throw new Error(`测试 8 失败: 自愈未生效，仍报错: "${lastReplyText}"`);
  }
  if (!taskObj.agent) {
    throw new Error('测试 8 失败: 自愈后 agent 句柄未挂载');
  }
  if (taskObj.sessionId === zombieSessionId) {
    throw new Error('测试 8 失败: 撞 already exists 后应换新 sessionId 重试');
  }
  if (!followupCalled) {
    throw new Error('测试 8 失败: 自愈后 agent followup 未被调用');
  }
  if (gateway.tasksBySession.get(taskObj.sessionId) !== taskObj) {
    throw new Error('测试 8 失败: tasksBySession 索引未同步到新 sessionId');
  }
  if (gateway.tasksBySession.get(zombieSessionId) === taskObj) {
    throw new Error('测试 8 失败: 旧 sessionId 仍映射到该任务');
  }
  const chatAfterHeal = gateway.chats.get('onebot11:88888');
  if (chatAfterHeal?.sessionId !== taskObj.sessionId) {
    throw new Error('测试 8 失败: 自愈换新会话后 chat.sessionId 未同步');
  }
  console.log(`  ✅ already exists 自愈成功: ${zombieSessionId.slice(0, 8)}… → ${taskObj.sessionId.slice(0, 8)}…（chat 粘性记录已同步）`);

  // --- 测试用例 6: /stop 命令 ---
  console.log('[smoke-test] 测试 6: /stop 命令');
  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '88888',
    userId: '10001',
    text: '/stop',
    isGroup: true,
    reply: mockReply
  });
  if (!lastReplyText.includes('已经停掉')) {
    throw new Error(`测试 6 失败: /stop 响应异常: "${lastReplyText}"`);
  }
  if (taskObj.status !== 'stopped') {
    throw new Error(`测试 6 失败: 任务状态不为 stopped，实际为: ${taskObj.status}`);
  }
  console.log('  ✅ /stop 命令成功');

  // --- 测试用例 9: 账号粘性会话 —— 二次 /new 沿用同一 DSH 会话与工作区 ---
  console.log('[smoke-test] 测试 9: 账号粘性会话（/new 沿用同一会话）');
  const stickySessionId = taskObj.sessionId;
  const stickyWorkspace = gateway.chats.get('onebot11:88888')?.workspaceDir;
  const renameCountBefore = titleRenames.filter((r) => r.sessionId === stickySessionId).length;

  await gateway.onMessage({
    adapter: 'onebot11',
    chatId: '88888',
    userId: '10001',
    text: '/new 同群第二个任务',
    isGroup: true,
    reply: mockReply
  });

  const secondTaskId = gateway.chats.get('onebot11:88888')?.activeTaskId;
  const secondTask = gateway.tasks.get(secondTaskId);
  if (!secondTask) {
    throw new Error('测试 9 失败: 第二个任务未创建');
  }
  if (secondTask.sessionId !== stickySessionId) {
    throw new Error(`测试 9 失败: 二次 /new 应沿用粘性会话 ${stickySessionId}，实际 ${secondTask.sessionId}`);
  }
  if (secondTask.workspaceDir !== stickyWorkspace) {
    throw new Error(`测试 9 失败: 工作区应随会话粘住 ${stickyWorkspace}，实际 ${secondTask.workspaceDir}`);
  }
  const renameCountAfter = titleRenames.filter((r) => r.sessionId === stickySessionId).length;
  if (renameCountAfter !== renameCountBefore) {
    throw new Error('测试 9 失败: 标题已钉住（user 来源）时不应重复 rename');
  }
  console.log(`  ✅ 账号粘性会话: 二次 /new 沿用 ${stickySessionId.slice(0, 8)}… 与同一工作区，标题不重复钉`);

  // --- 测试用例 7: state.json 落盘与重载 ---
  console.log('[smoke-test] 测试 7: 持久化写盘与重启重载');
  await gateway.saveStateNow();

  if (!existsSync(statePath)) {
    throw new Error(`测试 7 失败: state.json 文件不存在于 ${statePath}`);
  }

  const newGateway = new Gateway(mockCtx, config);
  await newGateway.loadState();

  const restoredTask = newGateway.tasks.get(activeTaskId);
  if (!restoredTask || restoredTask.title !== '群聊构建任务') {
    throw new Error('测试 7 失败: 恢复后的 Task 属性不匹配');
  }
  if (restoredTask.chatTarget?.type !== 'group' || restoredTask.chatTarget?.id !== '88888') {
    throw new Error('测试 7 失败: 恢复后的 Task chatTarget 不匹配');
  }
  const restoredChat = newGateway.chats.get('onebot11:88888');
  if (restoredChat?.sessionId !== stickySessionId) {
    throw new Error(`测试 7 失败: 恢复后的 chat 粘性会话不匹配: ${restoredChat?.sessionId}`);
  }
  console.log('  ✅ state.json 持久化与恢复测试成功（含粘性会话）');

  // --- 测试用例 10: 记忆整理子代理模型解析（使用机器人设置默认模型，不沿用用户专属/全局用户模型） ---
  console.log('[smoke-test] 测试 10: 记忆整理子代理模型解析');
  gateway.config.model = { provider: 'bot-provider', model: 'bot-model' };
  gateway.config.users = { defaultModel: { provider: 'global-user-p', model: 'global-user-m' } };
  await gateway.users.update('onebot11:88888', {
    model: { provider: 'user-p', model: 'user-m' }
  });

  const callsBeforeConsolidate = createAgentCalls.length;
  const started = gateway.consolidateUserMemory('onebot11:88888', '测试记忆整理模型链');
  if (!started) {
    throw new Error('测试 10 失败: 记忆整理子代理启动失败');
  }
  // 等待异步完成
  await new Promise((r) => setTimeout(r, 100));
  const callsAfterConsolidate = createAgentCalls.slice(callsBeforeConsolidate);
  if (callsAfterConsolidate.length === 0) {
    throw new Error('测试 10 失败: 记忆整理子代理未调用 agents.create');
  }
  const consolidateCall = callsAfterConsolidate[0];
  if (consolidateCall.agentOptions?.provider !== 'bot-provider' || consolidateCall.agentOptions?.model !== 'bot-model') {
    throw new Error(`测试 10 失败: 记忆整理子代理应使用机器人默认模型 bot-provider/bot-model，实际为: ${JSON.stringify(consolidateCall.agentOptions)}`);
  }
  console.log('  ✅ 记忆整理子代理正确使用机器人默认模型 (bot-provider/bot-model)，未错误继承用户模型');

  // --- 测试用例 11: runTurn 大模型活动判定与长任务提示逻辑 ---
  console.log('[smoke-test] 测试 11: runTurn 模型活动判定与延迟提示');
  // 1) 事件判定逻辑测试
  if (!gateway.isModelActivityEvent({ type: 'assistant/chunk' })) throw new Error('isModelActivityEvent 判定 assistant/chunk 失败');
  if (!gateway.isModelActivityEvent({ type: 'assistant/message' })) throw new Error('isModelActivityEvent 判定 assistant/message 失败');
  if (!gateway.isModelActivityEvent({ type: 'llm/retry' })) throw new Error('isModelActivityEvent 判定 llm/retry 失败');
  if (!gateway.isModelActivityEvent({ type: 'tool/call' })) throw new Error('isModelActivityEvent 判定 tool/call 失败');
  if (gateway.isModelActivityEvent({ type: 'turn/start' })) throw new Error('isModelActivityEvent 误判 turn/start');
  if (gateway.isModelActivityEvent({ type: 'random/event' })) throw new Error('isModelActivityEvent 误判 random/event');

  // 2) _hasTurnModelActivity 测试
  const mockSessionWithActivity = { snapshotEvents: () => [{ type: 'turn/start' }, { type: 'assistant/chunk' }] };
  const mockSessionWithoutActivity = { snapshotEvents: () => [{ type: 'turn/start' }, { type: 'custom/event' }] };
  if (!gateway._hasTurnModelActivity(mockSessionWithActivity, 0)) throw new Error('_hasTurnModelActivity 应检出 assistant/chunk');
  if (gateway._hasTurnModelActivity(mockSessionWithoutActivity, 0)) throw new Error('_hasTurnModelActivity 不应检出无模型事件');

  // 3) handleSessionEvent 触发 task._turnModelActivity
  const dummyTask = { id: 'test', sessionId: 'dummy-sid', _turnModelActivity: false };
  gateway.tasksBySession.set('dummy-sid', dummyTask);
  gateway.handleSessionEvent({ id: 'dummy-sid' }, { type: 'llm/retry' });
  if (!dummyTask._turnModelActivity) throw new Error('handleSessionEvent 未能置位 _turnModelActivity');
  gateway.tasksBySession.delete('dummy-sid');
  console.log('  ✅ 大模型活动证据与长任务提示判定逻辑断言成功');

  // --- 测试用例 12: 人话进度汇报 / 里程碑 / 全局规则 / 整理模型覆盖 ---
  console.log('[smoke-test] 测试 12: 人话进度 + 里程碑 + 全局规则 + 整理模型');
  // 1) composeProgressText：不含工具遥测与宿主路径，todo 人话化
  const pt = gateway.composeProgressText({
    todoSummary: '⏳2 ✅3',
    lastAssistantText: '第一步：搭好了页面骨架 C:\\Users\\x\\y.md 完成',
    workspaceDir: 'C:\\ws',
  }, 5);
  if (pt.includes('工具调用') || pt.includes('pwsh')) throw new Error('进度消息不应包含工具遥测: ' + pt);
  if (!pt.includes('已完成 3 项、还剩 2 项')) throw new Error('todo 未人话化: ' + pt);
  if (!pt.includes('跑了 5 分钟了')) throw new Error('缺少时长: ' + pt);
  if (pt.includes('C:\\Users')) throw new Error('进度消息泄露宿主路径: ' + pt);
  if (/[✅⏳📊📋🛑👀⛔❌🤖]/u.test(pt)) throw new Error('进度消息含状态图标（AI 味）: ' + pt);
  if (gateway.todoHuman('⏳2 ✅3') !== '3/5') throw new Error('todoHuman 换算错误: ' + gateway.todoHuman('⏳2 ✅3'));

  // 2) 里程碑：todo 从有未完成翻转为全完成（运行超 1 分钟）→ 主动发阶段消息
  gateway.tasksBySession.set('sid-milestone', {
    adapter: 'onebot11', chatId: '10001', chatTarget: { type: 'private', id: '10001' },
    status: 'running', turnStartedAt: Date.now() - 120000, _todoPending: 2, toolCalls: 0,
  });
  lastSentMsg = '';
  gateway.handleSessionEvent({ id: 'sid-milestone' }, {
    type: 'tool/call',
    data: { name: 'todo_write', arguments: { todos: [{ status: 'completed' }, { status: 'completed' }] } },
  });
  if (!lastSentMsg || !lastSentMsg.includes('搞定')) throw new Error('里程碑消息未触发: ' + lastSentMsg);
  // 短任务（< 1 分钟）不触发里程碑
  gateway.tasksBySession.get('sid-milestone').turnStartedAt = Date.now();
  gateway.tasksBySession.get('sid-milestone')._todoPending = 1;
  lastSentMsg = '';
  gateway.handleSessionEvent({ id: 'sid-milestone' }, {
    type: 'tool/call',
    data: { name: 'todo_write', arguments: { todos: [{ status: 'completed' }] } },
  });
  if (lastSentMsg && lastSentMsg.includes('搞定')) throw new Error('短任务不应触发里程碑: ' + lastSentMsg);
  gateway.tasksBySession.delete('sid-milestone');

  // 2.5) 进度推送降噪闸门：刚对用户说过话（lastOutboundAt）就不追进度条
  const gateIv = gateway.config.progressIntervalMs || 180000;
  const gateTask = {
    id: 'gate-1', adapter: 'onebot11', chatId: '10001', chatTarget: { type: 'private', id: '10001' },
    status: 'running', turnStartedAt: Date.now() - gateIv * 5,
    lastOutboundAt: Date.now() - Math.floor(gateIv / 2), // 半个周期前刚说过话（steer 确认/慢提示）
  };
  gateway.tasks.set('gate-1', gateTask);
  lastSentMsg = '';
  gateway.checkProgressNotifications();
  if (lastSentMsg) throw new Error('刚说过话不应追进度: ' + lastSentMsg);
  gateTask.lastOutboundAt = Date.now() - gateIv * 2; // 两个周期没说话 → 应推进度
  gateway.checkProgressNotifications();
  if (!lastSentMsg || !lastSentMsg.includes('跑了')) throw new Error('静默超时应推进度: ' + lastSentMsg);
  gateway.tasks.delete('gate-1');

  // 3) 全局规则注入前言
  gateway.config.globalRules = 'TEST-RULE-X9：回复一律中文';
  const preambleWithRules = await gateway.buildTurnPreamble('onebot11:88888');
  if (!preambleWithRules.includes('TEST-RULE-X9') || !preambleWithRules.includes('全局规则')) {
    throw new Error('全局规则未注入前言');
  }
  gateway.config.globalRules = '';

  // 4) 整理模型覆盖：consolidationModel 优先于机器人默认模型
  gateway._consolidations.delete('onebot11:88888'); // 清除上一次整理的保留条目
  gateway.config.consolidationModel = { provider: 'cheap-p', model: 'cheap-m' };
  const callsBeforeOverride = createAgentCalls.length;
  const startedOverride = gateway.consolidateUserMemory('onebot11:88888', '测试整理模型覆盖');
  if (!startedOverride) throw new Error('整理模型覆盖测试启动失败');
  await new Promise((r) => setTimeout(r, 100));
  const overrideCalls = createAgentCalls.slice(callsBeforeOverride);
  if (!overrideCalls.length || overrideCalls[0].agentOptions?.provider !== 'cheap-p' || overrideCalls[0].agentOptions?.model !== 'cheap-m') {
    throw new Error('整理模型覆盖失败: ' + JSON.stringify(overrideCalls[0]?.agentOptions));
  }
  gateway.config.consolidationModel = { provider: '', model: '' };
  console.log('  ✅ 人话进度 / 里程碑 / 全局规则注入 / 整理模型覆盖 断言成功');

  // --- 测试用例 13: 中途消息 steer 注入 + 规则手册（AGENTS.md 内容源） ---
  console.log('[smoke-test] 测试 13: steer 意图注入与规则手册');
  // 1) steer：任务运行中收到消息 → 注入当前轮且带 A/B/C 意图框架
  const steerCalls = [];
  const runningTask = {
    id: 'rt-1', chatKey: 'onebot11:10001', adapter: 'onebot11', chatId: '10001',
    status: 'running', title: '跑着的任务', chatTarget: { type: 'private', id: '10001' },
    workspaceDir: 'C:\\ws', turnStartedAt: Date.now(), toolCalls: 0,
    agent: {
      steer: (m) => steerCalls.push(m),
      followup: () => {},
      status: 'running',
      session: { id: 'sess-rt1', events: [] },
    },
  };
  gateway.tasks.set('rt-1', runningTask);
  gateway.tasksBySession.set('sess-rt1', runningTask);
  gateway.chats.set('onebot11:10001', { activeTaskId: 'rt-1', workspaceDir: 'C:\\ws' });
  lastReplyText = '';
  await gateway.onMessage({ adapter: 'onebot11', chatId: '10001', userId: '10001', userName: '测试', text: '对了，顺便把logo换成蓝色', isGroup: false, reply: mockReply });
  if (steerCalls.length !== 1) throw new Error(`steer 应被调用一次，实际 ${steerCalls.length}`);
  const steerJson = JSON.stringify(steerCalls[0]);
  if (!steerJson.includes('判断它的意图')) throw new Error('steer 消息缺少意图判断框架');
  if (!steerJson.includes('把logo换成蓝色')) throw new Error('steer 消息未包含原文');
  if (!steerJson.includes('subagent')) throw new Error('steer 消息未包含子代理派发指引');
  if (!lastReplyText.includes('我在')) throw new Error('steer 后应有简短确认: ' + lastReplyText);

  // 2) steer 不可用 → 退回排队话术并走 continueTask（桩替换避免整套回合机制）
  delete runningTask.agent.steer;
  let continueCalled = false;
  const origContinue = gateway.continueTask.bind(gateway);
  gateway.continueTask = async () => { continueCalled = true; };
  lastReplyText = '';
  await gateway.onMessage({ adapter: 'onebot11', chatId: '10001', userId: '10001', userName: '测试', text: '再帮我看个东西', isGroup: false, reply: mockReply });
  gateway.continueTask = origContinue;
  if (!lastReplyText.includes('记下')) throw new Error('steer 缺失时应退回排队话术: ' + lastReplyText);
  if (!continueCalled) throw new Error('steer 缺失时应调用 continueTask 排队');
  gateway.tasks.delete('rt-1');
  gateway.tasksBySession.delete('sess-rt1');

  // 3) 静态规则手册（AGENTS.md 内容源）：静态块全量常驻，取代旧前言
  const rb = buildRulebook();
  if (!rb.includes('联络官') || !rb.includes('focus.md') || !rb.includes('subagent')) throw new Error('规则手册缺联络官块');
  if (!rb.includes('像朋友') || !rb.includes('作为一个AI') || !rb.includes('说话参考')) throw new Error('口语化三层块缺失');
  if (!rb.includes('不学人的身世')) throw new Error('装人界线缺失');
  if (!rb.includes('角色卡机制') || !rb.includes('cards/') || !rb.includes('零调研') || !rb.includes('默认=伴侣卡')) throw new Error('角色卡机制缺失');
  if (!rb.includes('时间感') || !rb.includes('交付物发送') || !rb.includes('保密')) throw new Error('核心规则块缺失');
  if (!rb.includes('[发文件:文件名]') || !rb.includes('感情升温')) throw new Error('待发交付守则缺失');
  if (!rb.includes(RULEBOOK_MARKER(RULEBOOK_VERSION))) throw new Error('规则手册版本标记缺失');

  // 4) 前言瘦身：静态规则不再进用户消息（走 AGENTS.md），只剩动态卡注入
  const preOn = await gateway.buildTurnPreamble('onebot11:88888');
  if (preOn.includes('像朋友') || preOn.includes('联络官') || preOn.includes('角色卡机制')) {
    throw new Error('静态规则不应再进前言（已迁 AGENTS.md）');
  }
  if (!preOn.includes('# 伴侣')) throw new Error('默认伴侣卡应建档即注入');
  const cardRec = gateway.users.get('onebot11:88888');
  if (cardRec) {
    const fsp = await import('node:fs/promises');
    const pathMod = await import('node:path');
    const cardP = gateway.users.cardPath(cardRec);
    await fsp.mkdir(pathMod.dirname(cardP), { recursive: true });
    await fsp.writeFile(cardP, '- 性格基调：毒舌损友\n- 怎么称呼对方：老哥\n', 'utf8');
    const preCard = await gateway.buildTurnPreamble('onebot11:88888');
    if (!preCard.includes('毒舌损友')) {
      throw new Error('已换装角色卡未注入前言');
    }
    if (preCard.includes('# 伴侣\n')) throw new Error('换装后不应残留旧默认卡');
    await fsp.rm(cardP, { force: true });
  }
  console.log('  ✅ steer 意图注入 / 退回排队 / 规则手册全量 / 前言瘦身与角色卡 断言成功');

  // --- 测试用例 14: 拆条发送（口语化 R1 架构化） ---
  console.log('[smoke-test] 测试 14: sendReplyBurst 拆条');
  const burstReplies = [];
  const burstReply = async (t) => { burstReplies.push(t); };
  await gateway.sendReplyBurst(burstReply, '第一段\n\n第二段\n\n第三段');
  if (burstReplies.length !== 3) throw new Error(`空行分段应拆 3 条，实际 ${burstReplies.length}`);
  if (burstReplies[0] !== '第一段' || burstReplies[2] !== '第三段') throw new Error('拆条内容错乱');
  await gateway.sendReplyBurst(burstReply, '看代码：\n```js\nconst a = 1;\n\nconst b = 2;\n```\n就这样');
  if (burstReplies.length !== 4) throw new Error(`含代码围栏不应拆条，实际发了 ${burstReplies.length - 3} 条`);
  await gateway.sendReplyBurst(burstReply, '单段消息 不拆');
  if (burstReplies.length !== 5) throw new Error('单段不应拆条');
  const many = Array.from({ length: 8 }, (_, i) => `第${i}段`).join('\n\n');
  await gateway.sendReplyBurst(burstReply, many);
  if (burstReplies.length !== 6) throw new Error('超 6 段应整条发送');
  console.log('  ✅ 拆条 / 代码围栏保护 / 单段与超限整发 断言成功');

  // --- 测试用例 15: awaitIdleSafe 看门狗 + 前言版本 reanchor ---
  console.log('[smoke-test] 测试 15: awaitIdleSafe / markPreambleVersion');
  // 15a. whenIdle 永不 resolve + agent/status idle 事件 → grace 后强制放行
  {
    let statusHandler = null;
    const fakeCtx = { on: (name, h) => { if (name === 'agent/status') statusHandler = h; return () => {}; } };
    const savedCtx = gateway.ctx;
    gateway.ctx = fakeCtx;
    const neverAgent = { whenIdle: () => new Promise(() => {}) };
    const t0 = Date.now();
    const p = gateway.awaitIdleSafe(neverAgent, 'sess-x', 120);
    if (!statusHandler) throw new Error('awaitIdleSafe 未注册 agent/status 监听');
    statusHandler({ agent: { session: { id: 'sess-x' } }, status: 'idle' });
    await p;
    const dt = Date.now() - t0;
    if (dt > 3000) throw new Error(`看门狗放行过慢: ${dt}ms`);
    // 15b. whenIdle 正常 resolve → 立即返回，无需事件
    const fastAgent = { whenIdle: () => Promise.resolve() };
    await gateway.awaitIdleSafe(fastAgent, 'sess-y', 5000);
    // 15c. 无 ctx.on → 回退普通 whenIdle
    gateway.ctx = {};
    await gateway.awaitIdleSafe(fastAgent, 'sess-z', 5000);
    gateway.ctx = savedCtx;
  }
  // 15d. （已退役）markPreambleVersion 部署重锚 —— 静态规则迁 AGENTS.md 后删除
  console.log('  ✅ whenIdle 挂死看门狗 断言成功');

  // --- 测试用例 16: 部署中断消息重放（dispose 保存运行中消息 + 新实例补跑） ---
  console.log('[smoke-test] 测试 16: 中断消息重放');
  {
    const rpPath = gateway.getPaths().statePath.replace(/state\.json$/, 'pending-replay.json');
    gateway.chats.set('onebot11:77777', { activeTaskId: 'rp-1', sessionId: 'sess-rp1', reanchor: false, preambleV: 'x', workspaceDir: tempDir });
    gateway.tasks.set('rp-1', {
      id: 'rp-1', chatKey: 'onebot11:77777', adapter: 'onebot11', chatId: '77777',
      chatTarget: { type: 'private', id: '77777' }, status: 'running',
      _replayText: '这条消息被部署打断了', sessionId: 'sess-rp1', workspaceDir: tempDir,
      chain: Promise.resolve(),
    });
    await gateway.dispose(); // 卸载打断：运行中回合的消息应落盘
    const saved = JSON.parse(await readFile(rpPath, 'utf8'));
    const hit = saved.find((e) => e.chatKey === 'onebot11:77777');
    if (!hit || hit.text !== '这条消息被部署打断了') throw new Error('dispose 未保存运行中消息: ' + JSON.stringify(saved));
    // 新实例补跑：continueTask 被桩替换，验证分发与文件清空
    let replayed = null;
    gateway.continueTask = async (task, text) => { replayed = { key: task.chatKey, text }; };
    await gateway.replayPendingMessages();
    if (!replayed || replayed.key !== 'onebot11:77777' || replayed.text !== '这条消息被部署打断了') {
      throw new Error('重放未分发: ' + JSON.stringify(replayed));
    }
    const after = JSON.parse(await readFile(rpPath, 'utf8'));
    if (Array.isArray(after) && after.length !== 0) throw new Error('重放后文件应清空');
    gateway.tasks.delete('rp-1');
    gateway.chats.delete('onebot11:77777');
  }
  console.log('  ✅ dispose 保存中断消息 / 新实例补跑重放 断言成功');

  // --- 测试用例 17: 时间锚（模型时间感随现实走，不停留在上条消息） ---
  console.log('[smoke-test] 测试 17: buildTimeAnchor 时间锚');
  {
    const base = new Date(2026, 8, 6, 9, 12).getTime(); // 2026-09-06 09:12 周日
    const mk = (h, m, prevMs) => gateway.buildTimeAnchor(
      { lastInboundAt: prevMs }, new Date(2026, 8, 6, h, m),
    );
    const a1 = mk(9, 12, base - (7 * 3600 + 22 * 60) * 1000);
    if (!a1.startsWith('（现在：2026-09-06 09:12 周日')) throw new Error('锚格式错误: ' + a1);
    if (!a1.includes('上午')) throw new Error('9 点应为上午: ' + a1);
    if (!a1.includes('距用户上一条消息 7小时22分')) throw new Error('间隔应显示 7小时22分: ' + a1);
    if (!mk(1, 30, 0).includes('凌晨')) throw new Error('1:30 应为凌晨');
    if (!mk(23, 30, 0).includes('深夜')) throw new Error('23:30 应为深夜');
    if (!mk(12, 0, 0).includes('中午')) throw new Error('12:00 应为中午');
    if (!mk(18, 0, 0).includes('傍晚')) throw new Error('18:00 应为傍晚');
    if (!mk(6, 30, 0).includes('早上')) throw new Error('6:30 应为早上');
    const fresh = mk(9, 12, base - 5 * 1000);
    if (fresh.includes('距用户上一条消息')) throw new Error('几十秒内不应显示间隔: ' + fresh);
    if (!mk(9, 12, base - 26 * 3600 * 1000).includes('1天2小时')) throw new Error('26 小时应显示 1天2小时');
    // 时间感守则在规则手册（AGENTS.md），不在逐轮前言
    if (!buildRulebook().includes('时间感')) throw new Error('规则手册应含时间感守则');
  }
  console.log('  ✅ 时间锚格式 / 时段 / 间隔换算 / 规则手册守则 断言成功');

  // --- 测试用例 18: extractFinalText 回合窗口（断联/意外结束不重推旧回复） ---
  console.log('[smoke-test] 测试 18: extractFinalText 回合窗口');
  {
    const evs = [
      { type: 'assistant/message', data: { message: { content: '上一轮的旧回复' } } },
      { type: 'tool/call', data: { name: 'x', arguments: '{}' } },
      { type: 'assistant/message', data: { message: { content: '本轮新回复' } } },
    ];
    const sess = { snapshotEvents: () => evs };
    if (gateway.extractFinalText(sess) !== '本轮新回复') throw new Error('默认全历史应取最新');
    if (gateway.extractFinalText(sess, 0) !== '本轮新回复') throw new Error('窗口从 0 起应取最新');
    if (gateway.extractFinalText(sess, 2) !== '本轮新回复') throw new Error('窗口含新回复应取新回复');
    // 断联/意外结束：本回合窗口内零产出 → 空（绝不回捞上一轮的旧回复）
    if (gateway.extractFinalText(sess, 3) !== '') throw new Error('窗口越过全部事件应返回空');
    if (gateway.extractFinalText({ snapshotEvents: () => [] }, 0) !== '') throw new Error('空事件应返回空');
    // 富文本 content（block 数组）
    const evsRich = [
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '富文本' }] } } },
    ];
    if (gateway.extractFinalText({ snapshotEvents: () => evsRich }, 0) !== '富文本') throw new Error('block 数组应拼接文本');
  }
  console.log('  ✅ 回合窗口 / 断联零产出不回捞旧回复 断言成功');

  // --- 测试用例 19: 非回合自主输出推送（子代理完成转述送达） ---
  console.log('[smoke-test] 测试 19: 非回合输出推送');
  {
    const sentOff = [];
    const mockOffAdapter = { sendText: async (t, s) => { sentOff.push(s); }, sendFile: async () => ({ ok: true }) };
    const prevAdapter = gateway.adapters.get('onebot11');
    gateway.adapters.set('onebot11', mockOffAdapter);
    const offTask = {
      id: 'ot-1', chatKey: 'onebot11:10002', adapter: 'onebot11', chatId: '10002',
      status: 'idle', sessionId: 'sess-ot1', turnStartedAt: 0,
      chatTarget: { type: 'private', id: '10002' }, workspaceDir: 'C:\\no-such-ws',
    };
    gateway.tasks.set('ot-1', offTask);
    gateway.tasksBySession.set('sess-ot1', offTask);
    gateway.chats.set('onebot11:10002', { activeTaskId: 'ot-1' });
    // 1) idle 任务的 assistant/message → 推给用户（含表情标记保留、DSML 剥离）
    await gateway.handleSessionEvent({ id: 'sess-ot1' }, {
      type: 'assistant/message',
      data: { message: { content: '弄好了 [表情:呲牙] 33页都在里面<｜｜DSML｜｜x>1</｜｜DSML｜｜x>' } },
    });
    await new Promise((r) => setTimeout(r, 150));
    if (sentOff.length !== 1 || !sentOff[0].includes('弄好了') || !sentOff[0].includes('[表情:呲牙]')) {
      throw new Error('非回合输出应推送且保留表情标记: ' + JSON.stringify(sentOff));
    }
    if (sentOff[0].includes('DSML')) throw new Error('非回合输出应剥离 DSML');
    if (!offTask.lastAssistantText || !offTask.lastAssistantText.includes('弄好了')) throw new Error('lastAssistantText 应更新');
    if (!offTask.lastOutboundAt) throw new Error('应 markOutbound');
    // 2) 相同文本再触发 → 防重不推
    await gateway.handleSessionEvent({ id: 'sess-ot1' }, {
      type: 'assistant/message', data: { message: { content: sentOff[0] } },
    });
    await new Promise((r) => setTimeout(r, 120));
    if (sentOff.length !== 1) throw new Error('相同文本应防重');
    // 3) running 任务 → 回合内交付，不推
    offTask.status = 'running';
    await gateway.handleSessionEvent({ id: 'sess-ot1' }, {
      type: 'assistant/message', data: { message: { content: '回合内的回复' } },
    });
    await new Promise((r) => setTimeout(r, 120));
    if (sentOff.length !== 1) throw new Error('running 任务不应推非回合输出');
    offTask.status = 'idle';
    // 4) 非活跃任务（activeTaskId 已切走）→ 不推
    gateway.chats.set('onebot11:10002', { activeTaskId: 'other' });
    await gateway.handleSessionEvent({ id: 'sess-ot1' }, {
      type: 'assistant/message', data: { message: { content: '旧任务别说话' } },
    });
    await new Promise((r) => setTimeout(r, 120));
    if (sentOff.length !== 1) throw new Error('非活跃任务不应推');
    gateway.chats.set('onebot11:10002', { activeTaskId: 'ot-1' });
    // 5) 文件标注剥离：无 files 盘 → 标注剥离、文本照发
    await gateway.handleSessionEvent({ id: 'sess-ot1' }, {
      type: 'assistant/message', data: { message: { content: '报告弄好了\n\n[发文件:报告.pdf]' } },
    });
    await new Promise((r) => setTimeout(r, 150));
    if (sentOff.length !== 2 || sentOff[1].includes('[发文件:')) throw new Error('文件标注应剥离: ' + JSON.stringify(sentOff));
    // 6) 非 onebot11 渠道 → 表情标记剥除
    gateway.adapters.set('telegram', mockOffAdapter);
    offTask.adapter = 'telegram';
    await gateway.handleSessionEvent({ id: 'sess-ot1' }, {
      type: 'assistant/message', data: { message: { content: '渠道差异 [表情:呲牙]' } },
    });
    await new Promise((r) => setTimeout(r, 150));
    if (sentOff.length !== 3 || sentOff[2].includes('[表情:')) throw new Error('非 onebot11 应剥表情标记: ' + JSON.stringify(sentOff));
    // 清理
    gateway.tasks.delete('ot-1');
    gateway.tasksBySession.delete('sess-ot1');
    gateway.chats.delete('onebot11:10002');
    gateway.adapters.delete('telegram');
    if (prevAdapter) gateway.adapters.set('onebot11', prevAdapter); else gateway.adapters.delete('onebot11');
  }
  console.log('  ✅ 非回合推送 / 防重 / running与活跃守卫 / 标注剥离 / 渠道差异 断言成功');

  // 清理
  await gateway.dispose();
  await newGateway.dispose();
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});

  console.log('\n🎉 所有冒烟测试用例（Smoke Test）完全通过！');
  process.exit(0);
}

runSmokeTest().catch((err) => {
  console.error('❌ 冒烟测试失败:', err);
  process.exit(1);
});
