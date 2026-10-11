/**
 * @file lib/core.js
 * @description Bot Gateway 核心模块：TaskManager 任务管理、命令路由、会话驱动 (runTurn)、
 *              session/event 进度与工具事件监听、tasksBySession 索引优化、state.json 原子持久化与重启恢复、
 *              allowlist 与 allowGroups 安全闸门。
 */

import { writeFile, readFile, rename, mkdir, stat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, basename, extname, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger, makeUserMessage, getDshHomeDir, resolveBotGatewayPath } from './util.js';
import { UserStore, PERSONAS, DEFAULT_PERSONA, applySessionPolicy } from './users.js';
import { MediaStore } from './media.js';
import { stripFaceMarkers } from './faces.js';
import { createScreenWatch } from './screen-watch.js';

// 静态规则已迁工作区 AGENTS.md（lib/rulebook.js → seedWorkspace 播种；
// DSH 原生 agent-instructions 自动加载与 reconcile）。旧的 PREAMBLE_V /
// markPreambleVersion 部署重锚机制已退役。

export class Gateway {
  /**
   * @param {object} ctx - Cordis 上下文
   * @param {object} config - 插件配置
   */
  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = config;
    this.log = createLogger('core');

    this.adapters = new Map(); // kind -> adapterInstance
    this.chats = new Map(); // chatKey -> { activeTaskId, cwd }
    this.tasks = new Map(); // taskId -> Task
    this.tasksBySession = new Map(); // sessionId -> Task (高效事件处理索引)
    this.users = null; // UserStore（init() 中创建）
    this.mediaStore = null; // MediaStore（init() 中创建）
    this._consolidations = new Map(); // chatKey -> 记忆整理子代理状态 {status, reason, startedAt}
    this._timeAnchors = new Map(); // chatKey -> {anchor, at} 消息到达时间锚（runTurn/steer 消费）

    this._paths = null;
    this.saveTimer = null;
    this.progressTimer = null;
    this.unsubEvents = null;
    this.screenWatch = null; // 桌面截图监控（desktopWatch 启用时创建）
  }

  /**
   * 注册 Adapter
   */
  registerAdapter(adapter) {
    this.adapters.set(adapter.kind, adapter);
  }

  /**
   * 初始化 Gateway：载入持久化状态、开启定时任务、注册事件监听
   */
  async init() {
    await this.loadState();

    // 用户档案存储：每个远程用户一个专用文件夹 + 人格 + 会话权限
    // （users.json 与 state.json 同目录；用户数据根目录可由管理员指定，
    //   留空则默认与 state.json 同级的 users/）
    const { statePath } = this.getPaths();
    const dataRootCfg = this.config.users?.dataRoot;
    this.users = new UserStore({
      usersPath: statePath.replace(/state\.json$/, 'users.json'),
      usersRoot: dataRootCfg ? resolve(dataRootCfg) : statePath.replace(/state\.json$/, 'users'),
      defaultPersona: this.config.users?.defaultPersona,
      log: createLogger('users'),
    });
    await this.users.init();

    // 多媒体入库器（图片/文档/语音/视频 → 用户工作区内日期分区 + JSONL 索引）
    this.mediaStore = new MediaStore({
      log: createLogger('media'),
      getConfig: () => this.config.media || {},
    });

    // 历史粘性会话预建档：为每个发起过会话的用户供给档案与专用文件夹
    // （升级即面板可见，管理员可在用户下次发消息前预配人格/封禁）
    let provisioned = 0;
    for (const chatKey of this.chats.keys()) {
      try {
        const sep = chatKey.indexOf(':');
        const source = sep > 0 ? chatKey.slice(0, sep) : 'unknown';
        const account = sep > 0 ? chatKey.slice(sep + 1) : chatKey;
        let isGroup = false;
        for (const t of this.tasks.values()) {
          if (t.chatKey === chatKey && t.chatTarget?.type === 'group') { isGroup = true; break; }
        }
        if (!this.users.get(chatKey)) provisioned++;
        await this.users.ensureUser({ chatKey, source, account, isGroup });
      } catch (e) {
        this.log.warn(`历史用户建档失败 (${chatKey}): ${e.message}`);
      }
    }
    if (provisioned > 0) this.log.info(`历史会话预建档：${provisioned} 个用户`);

    // 部署 remount/进程中断的消息重放：旧实例 dispose 时保存的运行中消息，稍后补跑
    // （2026-09-06 事故：部署恰逢回合运行 → 回合被杀、用户消息石沉大海，用户被迫重发）
    const replayTimer = setTimeout(() => { this.replayPendingMessages().catch(() => {}); }, 15000);
    if (typeof replayTimer.unref === 'function') replayTimer.unref();

    // 监听全局 session/event 事件
    this.unsubEvents = this.ctx.on('session/event', (session, event) => {
      this.handleSessionEvent(session, event);
    });

    // 诊断：捕获 agent 循环内部被吞掉的错误（kick 的 catch 不上报）
    this._diagLog = [];
    try {
      const { appendFileSync } = await import('node:fs');
      this._diag = (line) => {
        const t = new Date().toISOString();
        try { appendFileSync(this.getPaths().statePath.replace(/state\.json$/, 'debug.log'), `[${t}] ${line}\n`); } catch {}
      };
    } catch { this._diag = () => {}; }
    // 诊断：捕获 agent 循环内部被吞掉的错误（kick 的 catch 不上报）。
    // 事件契约（dsh-agent）：单对象参数 —— agent/status → ({agent, status})，
    // agent/error → ({agent, turn, step, error})；事件为全 App 广播（含本地
    // 会话的 agent），只记录本插件管理的会话，避免 debug.log 被无关 agent
    // 的状态迁移刷屏（曾以错误的 (agent, payload) 双参解构记录，5 天灌入
    // 850+ 行 "id=?: undefined" 垃圾）。
    const ourSessionIds = () => {
      const ids = new Set();
      for (const t of this.tasks.values()) if (t.sessionId) ids.add(t.sessionId);
      for (const c of this.chats.values()) if (c.sessionId) ids.add(c.sessionId);
      return ids;
    };
    this.ctx.on('agent/error', (evt) => {
      const sid = evt?.agent?.session?.id ?? evt?.agent?.id;
      if (!sid || !ourSessionIds().has(sid)) return;
      this._diag?.(`agent/error session=${sid} turn=${evt?.turn} step=${evt?.step}: ${JSON.stringify(evt?.error)?.slice(0, 800)}`);
      // 记录到任务（runTurn 据此判断坏会话自愈：如 provider 失效 NO_ADAPTER）
      const t = this.tasksBySession.get(sid);
      if (t) {
        (t._turnErrors ??= []).push({
          code: evt?.error?.code || evt?.error?.name || '',
          message: String(evt?.error?.failure?.message || evt?.error?.message || ''),
          at: Date.now(),
        });
      }
    });
    this.ctx.on('agent/status', (evt) => {
      const sid = evt?.agent?.session?.id ?? evt?.agent?.id;
      if (!sid || !ourSessionIds().has(sid)) return;
      this._diag?.(`agent/status session=${sid}: ${evt?.status}`);
    });

    // 定时进度通知
    const interval = this.config.progressIntervalMs || 180000;
    if (interval > 0) {
      this.progressTimer = setInterval(() => {
        this.checkProgressNotifications();
      }, 30000); // 30s 扫描一次
    }

    // 桌面截图监控（desktopWatch.enabled = true 时启动：Electron desktopCapturer
    // 捕获全部屏幕 → onebot11 主动推送 → 滚动保留最近 N 张）
    if (this.config.desktopWatch?.enabled) {
      if (this.screenWatch) {
        // reconfigure 重建 Gateway 前旧实例的 screenWatch 已在 dispose 停止；
        // 防御：残留实例先停再建
        try { this.screenWatch.stop(); } catch {}
        this.screenWatch = null;
      }
      const { statePath } = this.getPaths();
      this.screenWatch = createScreenWatch({
        config: this.config,
        statePath,
        log: createLogger('screen-watch'),
        gateway: this,
      });
      await this.screenWatch.start().catch((e) => {
        this.log.warn(`桌面截图监控启动失败: ${e.message}`);
      });
    }

    this.log.info('Gateway 核心逻辑已初始化完成');
  }

  /**
   * 获取并缓存路径：tasksRoot 与 statePath (带环境探查与降级)
   */
  getPaths() {
    if (this._paths) return this._paths;

    // 统一走 util.js 的权威实现（支持 DSH_HOME 环境变量 + fileURLToPath 正确解码）。
    // 切勿在本文件重新手写推导：旧实现用 new URL(...).pathname（不解码百分号），
    // 安装路径含空格时会算出 `DSH%20Desktop` 伪路径，进而凭空建目录、把 tasks/state
    // 写到错误位置；且旧实现漏查 DSH_HOME，运行时无法定位真实 dsh-home。
    const dshHome = getDshHomeDir();
    const tasksRoot = resolveBotGatewayPath(this.config.tasksRoot, 'tasks');
    const statePath = resolveBotGatewayPath(this.config.statePath, 'state.json');

    // 兜底（未探到 dsh-home 标志物）时给出可操作的告警
    if (String(dshHome).endsWith('runtime-data')) {
      this.log.warn('未探查到 dsh-home 标志物 (settings.yaml/sessions)，已降级使用 runtime-data 存储路径。建议在 cordis.patch.yml 中显式指定 tasksRoot/statePath。');
    }

    this._paths = { tasksRoot, statePath };
    return this._paths;
  }

  /**
   * 注册与更新 Task 索引
   */
  registerTask(task) {
    this.tasks.set(task.id, task);
    if (task.sessionId) {
      this.tasksBySession.set(task.sessionId, task);
    }
  }

  /**
   * 从 state.json 读取恢复持久化状态
   */
  async loadState() {
    const { statePath } = this.getPaths();
    if (!existsSync(statePath)) return;

    try {
      const content = await readFile(statePath, 'utf8');
      const data = JSON.parse(content);

      if (data.chats) {
        for (const [k, v] of Object.entries(data.chats)) {
          this.chats.set(k, v);
        }
      }

      if (data.tasks) {
        for (const [id, taskData] of Object.entries(data.tasks)) {
          const task = {
            ...taskData,
            status: taskData.status === 'running' ? 'idle' : taskData.status, // 重启后重置 running 状态为 idle
            agent: null,
            dispose: null,
            chain: Promise.resolve(),
          };
          this.registerTask(task);
        }
      }

      // 账号粘性会话迁移：旧版 state.json 的 chat 没有 sessionId ——
      // 从当前活跃任务继承（首个粘性版本无需用户任何操作）
      let migrated = 0;
      for (const [k, chat] of this.chats.entries()) {
        if (!chat.sessionId && chat.activeTaskId) {
          const t = this.tasks.get(chat.activeTaskId);
          if (t?.sessionId) {
            chat.sessionId = t.sessionId;
            chat.workspaceDir = t.workspaceDir || null;
            migrated++;
            this.log.info(`Chat [${k}] 已迁移为账号粘性会话: ${t.sessionId}`);
          }
        }
      }
      if (migrated > 0) await this.saveStateNow(); // 迁移结果立即落盘

      this.log.info(`已载入历史持久化状态: ${this.chats.size} 个 Chat, ${this.tasks.size} 个 Task`);
    } catch (e) {
      this.log.error('载入 state.json 失败:', e);
    }
  }

  /**
   * 触发状态写盘（节流 2s 写入）
   */
  saveStateThrottled() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(async () => {
      this.saveTimer = null;
      await this.saveStateNow();
    }, 2000);
  }

  /**
   * 立即原子持久化写入 state.json
   */
  async saveStateNow() {
    const { statePath } = this.getPaths();
    const parentDir = dirname(statePath); // 不用 resolve(statePath,'..')：那是「把文件名当目录再退一级」，靠巧合成立
    try {
      await mkdir(parentDir, { recursive: true });

      const chatsObj = {};
      for (const [k, v] of this.chats.entries()) {
        chatsObj[k] = v;
      }

      const tasksObj = {};
      for (const [id, t] of this.tasks.entries()) {
        // 排除引用句柄
        const { agent, dispose, chain, ...serializable } = t;
        tasksObj[id] = serializable;
      }

      const stateData = {
        version: 1,
        chats: chatsObj,
        tasks: tasksObj,
        updatedAt: Date.now(),
      };

      const tmpPath = `${statePath}.tmp`;
      await writeFile(tmpPath, JSON.stringify(stateData, null, 2), 'utf8');
      await rename(tmpPath, statePath);
    } catch (e) {
      this.log.error('保存 state.json 抛错:', e);
    }
  }

  /**
   * 标记「刚向用户发过消息」—— 进度推送的降噪依据：刚说过话就不追进度条，
   * 避免出现「我看看怎么安排」之后紧接「已经跑了 3 分钟」的自相矛盾连发
   * （2026-09-05 截图事故）。
   */
  markOutbound(task, at = Date.now()) {
    if (task) task.lastOutboundAt = at;
  }

  /**
   * 时间锚：每条用户消息到达时的现实时间 + 距上一条消息的间隔。
   * 模型的时间感必须跟随现实 —— 不能停留在上一条消息的时刻（用户睡一觉
   * 回来 / 白天回来，别还在"怎么还不睡"）。随用户消息一起注入上下文。
   * @param {object} task - 任务记录（读 lastInboundAt 算间隔）
   * @param {Date} [now] - 可注入的当前时刻（测试用）
   */
  buildTimeAnchor(task, now = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    const wd = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
    const h = now.getHours();
    const part = h < 5 ? '凌晨' : h < 8 ? '早上' : h < 11 ? '上午' : h < 13 ? '中午'
      : h < 17 ? '下午' : h < 19 ? '傍晚' : h < 23 ? '晚上' : '深夜';
    let gap = '';
    const prev = Number(task?.lastInboundAt) || 0;
    if (prev > 0) {
      const mins = Math.max(0, Math.round((now.getTime() - prev) / 60000));
      if (mins >= 1) {
        const span = mins < 60 ? `${mins}分钟`
          : mins < 1440 ? `${Math.floor(mins / 60)}小时${mins % 60 ? `${mins % 60}分` : ''}`
            : `${Math.floor(mins / 1440)}天${Math.floor((mins % 1440) / 60)}小时`;
        gap = `，距用户上一条消息 ${span}`;
      }
    }
    return `（现在：${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(h)}:${pad(now.getMinutes())} 周${wd} ${part}${gap}）`;
  }

  /**
   * 收到消息统一回调 (来自各 adapter)
   */
  async onMessage({ adapter, chatId, userId, userName, text, media, isGroup, reply }) {
    text = (text || '').trim();
    const mediaItems = Array.isArray(media) ? media : [];
    if (!text && mediaItems.length === 0) return;

    // 表情标记门控：onebot11 的 sendText 会把 [表情:xx] 渲染成 QQ 原生小黄脸；
    // 其余通道没有原生表情概念，剥掉标记防止字面量漏给用户
    if (adapter !== 'onebot11' && typeof reply === 'function') {
      const rawReply = reply;
      reply = async (t) => rawReply(stripFaceMarkers(t));
    }

    const chatKey = `${adapter}:${chatId}`;
    const adapterInst = this.adapters.get(adapter);
    const adapterCfg = adapterInst?.deps?.config?.adapters?.[adapter] || this.config.adapters?.[adapter] || {};

    // 1. allowGroups 群聊允许列表校验（群聊专属；不在允许列表则静默忽略，不发送 reply 刷屏）
    if (isGroup) {
      const allowGroups = adapterCfg.allowGroups || [];
      if (allowGroups.length > 0 && !allowGroups.map(String).includes(String(chatId))) {
        this.log.info(`群聊 [${chatId}] 未在 allowGroups 允许列表中，静默忽略消息`);
        return;
      }
    }

    // 2. allowUsers 用户允许列表校验
    const allowUsers = adapterCfg.allowUsers || [];
    const isAllowed = allowUsers.length === 0 
      ? false // 空允许列表拒绝所有人
      : allowUsers.map(String).includes(String(userId));

    if (!isAllowed) {
      this.log.warn(`拒绝未授权用户 [${userId}] 的请求 (${chatKey})`);
      await reply(`你还不在名单里，现在聊不了。你的账号标识是 ${userId}，找管理员开通一下。`).catch(() => {});
      return;
    }

    // 2.5 用户档案：首触建档（专用文件夹 + 人格 + 权限），被封禁则拒绝
    let userRec = null;
    if (this.users) {
      try {
        userRec = await this.users.ensureUser({
          chatKey, source: adapter, account: String(chatId), userName, isGroup,
        });
      } catch (e) {
        this.log.warn(`用户建档失败 (${chatKey}): ${e.message}`);
      }
      if (userRec?.blocked) {
        await reply('你的会话被管理员停用了，有疑问就联系管理员。').catch(() => {});
        return;
      }
    }

    // 构造/刷新 chatTarget 结构
    const chatTarget = { type: isGroup ? 'group' : 'private', id: String(chatId) };

    // 2.8 多媒体入库：抓进该用户工作区（沙箱内），按日期分区 + JSONL 索引。
    // 说明拼进本轮 prompt 交给 agent 自取（read_image / read / grep 索引），
    // 不回传路径给用户。命令消息（/xxx）不做入库。
    let mediaBrief = '';
    if (mediaItems.length > 0 && this.mediaStore && userRec && !text.startsWith('/')) {
      const chatForMedia = this.chats.get(chatKey);
      const wsDir = chatForMedia?.workspaceDir || this.users.userDir(userRec);
      try {
        const res = await this.mediaStore.ingest(wsDir, mediaItems.map((m) => ({ ...m, from: userName || userId })));
        mediaBrief = res.brief || '';
        if (res.saved.length || res.skipped.length) {
          this.log.info(`媒体入库 [${chatKey}]：成功 ${res.saved.length} / 跳过 ${res.skipped.length}`);
          this._diag?.(`[media] ${chatKey} saved=${res.saved.map((r) => r.file).join(',')} skipped=${res.skipped.length}`);
        }
      } catch (e) {
        this.log.warn(`媒体入库异常 [${chatKey}]: ${e.message}`);
      }
      if (!text) text = '（用户只发了媒体，没有文字说明 —— 先看内容，再自然回应）';
      if (mediaBrief) text = `${mediaBrief}${text}`;
    }

    // 3. 命令匹配判断
    if (text.startsWith('/')) {
      await this.handleCommand({ adapter, chatId, chatKey, userId, userName, text, isGroup, reply });
      return;
    }

    // 4. 非命令普通文本消息
    let chat = this.chats.get(chatKey);
    let activeTask = chat?.activeTaskId ? this.tasks.get(chat.activeTaskId) : null;

    // 4.5 时间锚：消息到达时刻的现实时间 + 距上一条的间隔（先读旧值算间隔，
    //     再刷新到达时刻）。runTurn/steer 注入给模型 —— 时间感随现实走，
    //     不停留在上一条消息的时刻（用户睡一觉/白天回来，别说"怎么还不睡"）
    const timeAnchor = this.buildTimeAnchor({ lastInboundAt: chat?.lastInboundAt });
    if (chat) chat.lastInboundAt = Date.now();
    this._timeAnchors.set(chatKey, { anchor: timeAnchor, at: Date.now() });

    if (!activeTask || activeTask.status === 'stopped') {
      // 当前 Chat 无活跃任务 -> 自动新建任务（无需命令，直接说话即可）
      await this.handleNewTask({ adapter, chatId, chatKey, userId, promptText: text, isGroup, reply });
    } else if (activeTask.status === 'running') {
      // 正在运行中 → 中途消息注入当前轮（steer：next-step 语义，agent 在
      // 当前执行步立刻看到），由 agent 自行判断意图：
      //   A.对当前任务的调整意见 → 当场改方向；
      //   B.无关的新任务 → 派 subagent 子代理，不打断手头工作；
      //   C.闲聊/催问 → 简短回应不中断。
      // steer 不可用或抛错时退回排队（下一轮处理），行为与旧版一致。
      activeTask.chatTarget = chatTarget;
      let steered = false;
      try {
        if (activeTask.agent && typeof activeTask.agent.steer === 'function') {
          const steerText = `${(this._timeAnchors.get(chatKey)?.anchor) || ''}（用户中途发来一条消息。先判断它的意图，再按对应方式处理 —— 判断过程不用向用户解释：\n`
            + 'A. 是对当前任务的调整/补充意见 → 立即调整当前执行；\n'
            + 'B. 是与当前任务无关的新任务 → 不打断当前任务，用 subagent 工具派发给子代理执行（没有子代理工具就记下来，当前任务完成后马上做）；\n'
            + 'C. 是闲聊或催问进度 → 简短自然回应即可，不中断工作。\n'
            + `消息内容：${text}）`;
          activeTask.agent.steer(makeUserMessage(steerText));
          this._timeAnchors.delete(chatKey); // 锚已随 steer 消费（抛错则留在 Map 给排队路径）
          steered = true;
        }
      } catch (e) {
        this.log.warn(`steer 注入失败 [${chatKey}]: ${e.message}`);
      }
      if (steered) {
        await reply('嗯，我在。').catch(() => {});
        this.markOutbound(activeTask);
      } else {
        await reply(`上一条还在弄，这句先记下，弄完接着回你`).catch(() => {});
        this.markOutbound(activeTask);
        await this.continueTask(activeTask, text, reply);
      }
    } else {
      // 空闲续聊状态 -> 重新挂载句柄并执行 runTurn
      activeTask.chatTarget = chatTarget;
      await this.continueTask(activeTask, text, reply);
    }
  }

  /**
   * 命令集解析路由
   */
  async handleCommand({ adapter, chatId, chatKey, userId, text, isGroup, reply }) {
    const spaceIdx = text.indexOf(' ');
    const cmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
    const argsStr = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

    switch (cmd) {
      case '/help':
        await reply([
          '直接说话即可 —— 不需要命令，我会判断你的意图（闲聊、问答、游戏、陪伴、生活服务或任务）自动响应。',
          '',
          '高级命令（可选）：',
          '• /new <描述> — 强制开启新话题（同账号沿用同一持久会话）',
          '• /status [taskId] — 查看任务当前实时状态',
          '• /list — 列出当前聊天最近 10 个任务',
          '• /stop [taskId] — 停止运行中的任务',
          '• /switch <taskId> — 切换当前活跃任务',
          '• /cwd <绝对路径|reset> — 设置或重置默认工作目录（全局管理员人格专用）',
          '• /桌面 — 立即拍一张当前桌面截图发给你',
          '• /pair — 获取手机配对信息与二维码（全局管理员专用）',
          '• /help — 查看帮助'
        ].join('\n')).catch(() => {});
        break;

      case '/new':
        await this.handleNewTask({ adapter, chatId, chatKey, userId, rawArgs: argsStr, isGroup, reply });
        break;

      case '/status':
        await this.handleStatus({ chatKey, taskIdArg: argsStr, reply });
        break;

      case '/list':
        await this.handleList({ chatKey, reply });
        break;

      case '/stop':
        await this.handleStop({ chatKey, taskIdArg: argsStr, reply });
        break;

      case '/switch':
        await this.handleSwitch({ chatKey, taskIdArg: argsStr, reply });
        break;

      case '/cwd':
        await this.handleCwd({ chatKey, pathArg: argsStr, reply });
        break;

      case '/桌面':
      case '/desktop':
        await this.handleDesktopShot({ chatKey, adapter, chatId, isGroup, reply });
        break;

      case '/pair':
      case '/配对':
      case '/mobile':
        await this.handlePair({ adapter, chatId, chatKey, userId, isGroup, reply });
        break;

      default:
        await reply(`未识别的命令 "${cmd}"。请输入 /help 查看可用命令列表。`).catch(() => {});
        break;
    }
  }

  /**
   * 处理 /new 指令：创建 Task、Session、Agent
   */
  async handleNewTask({ adapter, chatId, chatKey, userId, promptText, rawArgs, isGroup = false, reply }) {
    let taskText = promptText || rawArgs || '';
    let specifiedCwd = null;

    // 解析 --cwd 选项
    if (rawArgs && rawArgs.includes('--cwd')) {
      const match = rawArgs.match(/^(.*?)\s*--cwd\s+(\S+)(.*)$/);
      if (match) {
        taskText = (match[1] + ' ' + match[3]).trim();
        specifiedCwd = match[2];
      }
    }

    if (!taskText) {
      await reply('请提供任务描述，用法：/new <任务描述> [--cwd <绝对路径>]').catch(() => {});
      return;
    }

    const taskId = randomUUID().replace(/-/g, '').slice(0, 4);
    const { tasksRoot } = this.getPaths();

    // 确立 workspaceDir 优先级。
    // 新会话默认 = 该用户专用文件夹（首触已建档供给）；全局管理员人格可沿用
    // --cwd > chat.cwd 显式指定；受限人格强制锁定在专用文件夹内（沙箱根 = cwd）。
    let chat = this.chats.get(chatKey) || { activeTaskId: null, cwd: null, sessionId: null, workspaceDir: null };
    const userRec = this.users?.get(chatKey) || null;
    const persona = userRec ? (PERSONAS[userRec.persona] || PERSONAS[DEFAULT_PERSONA]) : null;
    const dateStr = new Date().toISOString().slice(0, 10);
    const slug = taskText.slice(0, 15).replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '_');
    const userDir = userRec ? join(this.users.usersRoot, userRec.folder) : null;
    const defaultDir = userDir || join(tasksRoot, `${dateStr}-${taskId}-${slug}`);
    const confined = !(persona && persona.sandbox === 'danger-full-access'); // fail-closed：persona 为 null（users 未就绪/该 chatKey 未注册）时按受限处理

    // 账号粘性会话：同一 chatKey（群/用户）的所有任务共用同一 DSH 会话与工作区。
    // DSH 会话与 cwd 绑定（不可更换），故工作区随会话一起粘住。
    let workspaceDir;
    if (chat.sessionId) {
      const bound = chat.workspaceDir || defaultDir;
      if (specifiedCwd && resolve(specifiedCwd) !== resolve(bound)) {
        await reply(`ℹ️ 已绑定专属工作区（${bound.split(/[\\/]/).pop()}），--cwd 已忽略。`).catch(() => {});
      }
      workspaceDir = bound;
    } else if (confined) {
      // 受限人格：锁定专用文件夹（workspace-write 沙箱的可写根 = 会话 cwd）
      if (specifiedCwd || chat.cwd) {
        await reply(`ℹ️ 当前人格「${persona.label}」已限制在你的专用文件夹内，--cwd 已忽略。`).catch(() => {});
      }
      workspaceDir = resolve(defaultDir);
    } else {
      workspaceDir = resolve(specifiedCwd || chat.cwd || defaultDir);
    }

    try {
      await mkdir(workspaceDir, { recursive: true });
    } catch (e) {
      this.log.error(`工作目录创建失败 [${chatKey}] "${workspaceDir}": ${e.message}`);
      await reply('刚才初始化出了点问题，稍后再试一次，或者联系管理员。').catch(() => {});
      return;
    }

    // 历史粘性工作区与专用文件夹不一致时，向实际工作区播种自进化要素
    // （受限人格；人格提示词引用"本工作区的 PROFILE.md"，缺了就补上）
    if (userRec && persona && persona.sandbox === 'workspace-write' && userDir
      && resolve(workspaceDir) !== resolve(userDir)) {
      await this.users.seedWorkspace(workspaceDir, userRec);
    }

    // 粘性会话：chat 已有 sessionId 则沿用（同账号全部对话进同一 DSH 会话）
    const sessionId = chat.sessionId || randomUUID();
    const task = {
      id: taskId,
      chatKey,
      adapter,
      chatId,
      userId,
      chatTarget: { type: isGroup ? 'group' : 'private', id: String(chatId) },
      sessionId,
      title: taskText.slice(0, 40),
      workspaceDir,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'idle',
      agent: null,
      dispose: null,
      lastError: null,
      turnStartedAt: 0,
      lastProgressAt: 0,
      currentTool: '',
      toolCalls: 0,
      todoSummary: '',
      lastAssistantText: '',
      chain: Promise.resolve(),
    };

    this.registerTask(task);
    chat.activeTaskId = taskId;
    chat.sessionId = sessionId;
    chat.workspaceDir = workspaceDir;
    this.chats.set(chatKey, chat);
    this.saveStateThrottled();

    // 确保与 DSH 真实运行机制一致挂载 session 与 agent
    const attachOk = await this.ensureAgentHandle(task, reply);
    if (!attachOk) return;

    // 会话权限应用（沙箱模式 + 审批策略；粘性会话幂等，人格变更后重应用）
    await this.applyUserPolicy(task);

    // 首次提示词：远程上下文通知 + 人格设定 + 自进化指令 + 用户档案摘要
    const preamble = await this.buildTurnPreamble(chatKey, { first: true });
    const fullPrompt = `${preamble}${taskText}`;

    await this.runTurn(task, fullPrompt, reply, taskText);
  }

  /**
   * 构造每轮提示词前言：远程通道说明 + 人格设定（若有）+ 自进化机制说明；
   * first=true 时附带 PROFILE.md 摘要（≤1500 字符）即时锚定用户认知。
   */
  /**
   * 构造会话首轮锚定前言（新会话首条消息用，一次性小体量）：实时角色卡 +
   * 用户档案摘要 + 管理员全局规则。
   * 静态规则（通道/说话方式/保密/交付物/表情/角色卡机制/记忆分层/联络官模式）
   * 已迁往工作区 AGENTS.md —— DSH 原生 agent-instructions 启动自动加载、改版
   * 自动 reconcile，不再随用户消息注入、不再需要部署重锚（2026-09-06 用户
   * 反馈：整坨前言砸进用户消息「很影响使用感受」）。待发文件清单改为 runTurn
   * 逐条轻量标注（pendingTrayBrief）。
   */
  async buildTurnPreamble(chatKey, { first = false } = {}) {
    const parts = [];
    const userRec = this.users?.get(chatKey);
    if (userRec) {
      // 实时角色卡（机器人自己维护）：已定调则注入内容，空模板不注入
      let cardBody = '';
      try { cardBody = await this.users.readCard(chatKey); } catch { /* 无卡不阻塞 */ }
      const cardReady = Boolean(cardBody) && !cardBody.includes('待定调');
      if (cardReady) {
        const cardExcerpt = cardBody.length > 1200 ? `${cardBody.slice(0, 1200)}…（截断，完整见 soul/角色卡.md）` : cardBody;
        parts.push(`（你的实时角色卡（soul/角色卡.md，自己写自己改）：\n${cardExcerpt}\n）`);
      }
      if (first) {
        try {
          const profile = await this.users.readProfile(chatKey);
          const body = profile.replace(/^#.*$/m, '').trim();
          if (body && !body.startsWith('（待积累）') && body !== '') {
            const excerpt = body.length > 1500 ? body.slice(0, 1500) + '…（截断，完整见 PROFILE.md）' : body;
            parts.push(`（用户档案摘要：\n${excerpt}\n）`);
          }
        } catch { /* 档案读取失败不阻塞任务 */ }
      }
    }
    // 全局规则（管理员维护，面板可改）：对所有用户所有人格生效，优先级最高
    const rules = String(this.config.globalRules || '').trim();
    if (rules) {
      const r = rules.length > 2000 ? `${rules.slice(0, 2000)}…` : rules;
      parts.push(`（全局规则（管理员设定，优先级最高，必须遵守）：\n${r}\n）`);
    }
    return parts.length > 0 ? parts.join('\n\n') + '\n\n' : '';
  }

  /**
   * 会话权限应用：把人格对应的沙箱模式 + approval=never 写入会话事件日志。
   * 幂等：与用户记录的 policyApplied（sessionId+sandbox+approval）一致则跳过；
   * 人格切换或自愈换新 sessionId 后重新应用。
   */
  async applyUserPolicy(task) {
    try {
      const userRec = this.users?.get(task.chatKey);
      if (!userRec || !task.agent?.session) return;
      const persona = PERSONAS[userRec.persona] || PERSONAS[DEFAULT_PERSONA];
      const desired = { sessionId: task.sessionId, sandbox: persona.sandbox, approval: 'never' };
      const applied = userRec.policyApplied;
      if (applied && applied.sessionId === desired.sessionId
        && applied.sandbox === desired.sandbox && applied.approval === desired.approval) return;
      const ok = applySessionPolicy(task.agent.session, desired);
      if (ok) {
        userRec.policyApplied = desired;
        this.users.persistThrottled();
        this.log.info(`会话权限已应用 [${task.chatKey}]: sandbox=${desired.sandbox} approval=${desired.approval}（可写根=${task.workspaceDir}）`);
      } else {
        this.log.warn(`会话权限应用失败 [${task.chatKey}]（session.append 不可用，维持部署默认）`);
      }
    } catch (e) {
      this.log.warn(`会话权限应用异常 [${task.chatKey}]: ${e.message}`);
    }
  }

  /**
   * 重置用户工作区（面板「重置」按钮）：解除粘性会话绑定，下一条消息将按当前
   * 人格重新供给会话与工作区（受限人格 → 专用文件夹）。原会话/任务记录保留。
   */
  async resetUserWorkspace(chatKey) {
    const chat = this.chats.get(chatKey);
    if (!chat) return false;
    chat.sessionId = null;
    chat.workspaceDir = null;
    chat.cwd = null;
    chat.activeTaskId = null;
    chat.reanchor = false;
    this.saveStateThrottled();
    const rec = this.users?.get(chatKey);
    if (rec) {
      rec.policyApplied = null;
      rec._rotatePending = false; // 重置即已解绑，轮换无意义
      rec._turnCount = 0;
      await this.users.persist();
    }
    return true;
  }

  /**
   * 远程会话显示名：来源-用户类型-账号-远程会话（用于钉住 DSH 侧边栏标题）
   */
  sessionDisplayName(task) {
    const SOURCE_NAMES = { onebot11: 'QQ', qqofficial: 'QQ官方', telegram: 'Telegram', feishu: '飞书', dingtalk: '钉钉' };
    const src = SOURCE_NAMES[task.adapter] || task.adapter;
    const typ = task.chatTarget?.type === 'group' ? '群组' : '用户';
    const account = task.chatTarget?.id ?? task.chatId ?? '?';
    return `${src}-${typ}-${account}-远程会话`;
  }

  /**
   * 钉住会话标题：sessionTitle.rename 以 user 来源追加 session/title 事件，
   * 压制 LLM 自动命名（不会随后续消息被覆盖）。失败不影响任务本身。
   */
  applySessionTitle(task) {
    try {
      const sessionTitle = this.ctx.get('sessionTitle');
      if (!sessionTitle || typeof sessionTitle.rename !== 'function') return;
      const session = task.agent?.session;
      if (!session) return;
      const desired = this.sessionDisplayName(task);
      const current = typeof sessionTitle.get === 'function' ? sessionTitle.get(session) : undefined;
      if (current?.title === desired && current?.source?.kind === 'user') return; // 已钉住
      sessionTitle.rename(session, desired);
      this.log.info(`已钉住远程会话标题: ${desired} (session=${task.sessionId})`);
    } catch (e) {
      this.log.warn(`钉住会话标题失败（不影响任务）: ${e.message}`);
    }
  }

  /**
   * 组装 agent 创建上下文（模型选择 + preset 解析 + setup 组装）。
   * ensureAgentHandle（用户会话）与 consolidateUserMemory（记忆整理子代理）共用。
   * 注意：setup 的返回值会被 agent 工厂调 .commit()，必须返回 undefined
   * （不能把 presets.mount 的返回值透传出去）。
   * @param {{ignoreConfigModel?: boolean}} [opts] ignoreConfigModel=true 跳过
   *        config.model（坏会话自愈重建时用 —— config 里配的 provider 可能正是失效源）
   */
  async buildAgentContext(opts = {}) {
    const agents = this.ctx.get('agents');
    if (!agents) return null;

    // 模型选择链：用户专属（调用方传入 override）> config.model（除非
    // ignoreConfigModel）> 系统默认。自愈重建时 override 与 config 全跳过。
    const override = opts.modelOverride;
    const hasOverride = Boolean(override?.provider && override?.model);
    const defaultModelService = this.ctx.get('agentDefaultModel');
    const selection = (hasOverride && !opts.ignoreConfigModel)
      ? { provider: override.provider, model: override.model }
      : (!opts.ignoreConfigModel && this.config.model?.provider
        ? this.config.model
        : (defaultModelService?.currentSelection?.() || {}));
    const agentOptions = (selection.provider && selection.model)
      ? { provider: selection.provider, model: selection.model }
      : undefined;

    // Agent Preset 组装（对齐 apiproxy composeAgent）：preset 挂载工具集与能力，
    // 不挂载则模型没有任何工具可用，只会空谈而无法执行任务。
    const presets = this.ctx.get('agentPresets');
    let presetId = undefined;
    if (presets && typeof presets.resolve === 'function') {
      try {
        presetId = (await presets.resolve(this.config.agentPreset || undefined)).id;
      } catch (e) {
        this.log.warn(`解析 agent preset 失败（将退化为无工具 agent）: ${e.message}`);
      }
    }
    const composeSetup = async (agentCtx) => {
      if (!presets || presetId === undefined) return;
      await presets.mount(agentCtx, presetId);
    };
    return { agents, agentOptions, presetId, composeSetup };
  }

  /**
   * 确保 Task 拥有可用的 DSH Agent 句柄。
   * 严格对齐 dsh-host-apiproxy 的 ensureSession 模式：
   *   1) agents.get(sessionId) 活跃句柄直接复用；
   *   2) 持久化里已存在该会话（重启恢复）→ agents.resume；
   *   3) 全新会话 → agents.create（其内部 prepare+enter 会自行建会话，
   *      绝不能提前 sessions.create，否则 enter 抛 "already exists"）；
   *   4) create 撞 "already exists"（sessions store 残留条目：GUI 侧边栏
   *      删除过的会话文件进了回收站但内存条目未释放 / resume 半途失败的
   *      现场）→ 换新 sessionId 自愈重试，任务不中断。
   */
  async ensureAgentHandle(task, reply, opts = {}) {
    if (task.agent) return true;

    try {
      // 模型 override：用户专属 > 全局用户默认（空则不覆盖，走 config/系统默认）；
      // ignoreConfigModel（自愈重建）时跳过两者，强制系统默认
      let modelOverride = null;
      if (!opts.ignoreConfigModel) {
        const um = this.users?.get(task.chatKey)?.model;
        if (um?.provider && um?.model) modelOverride = um;
        else {
          const gm = this.config.users?.defaultModel;
          if (gm?.provider && gm?.model) modelOverride = gm;
        }
      }
      const ctx0 = await this.buildAgentContext({ ...opts, modelOverride });
      if (!ctx0) {
        throw new Error('DSH 核心服务 ctx.agents 未准备好');
      }
      const { agents, agentOptions, presetId, composeSetup } = ctx0;

      // 1) 活跃 agent 直接复用
      const live = agents.get(task.sessionId);
      if (live && live.agent) {
        task.agent = live.agent;
        // 粘性会话下多个 Task 共享同一 agent：dispose 只归创建它的 Task 管，
        // 复用方置空，避免 /stop 或清理误拆共享 agent。
        task.dispose = null;
        this.applySessionTitle(task);
        return true;
      }

      // 2) 已持久化的会话 → resume 恢复
      const persistence = this.ctx.get('sessionPersistence');
      if (persistence && typeof persistence.list === 'function') {
        try {
          const stored = (await persistence.list()).find((h) => h && h.id === task.sessionId);
          if (stored) {
            this.log.info(`Task [${task.id}] 命中持久化会话，resume 恢复`);
            const resumed = await agents.resume({
              resumeSessionId: task.sessionId,
              ...(agentOptions ? { agentOptions } : {}),
              setup: composeSetup,
            });
            task.agent = resumed.agent;
            task.dispose = resumed.dispose;
            this.applySessionTitle(task);
            return true;
          }
        } catch (e) {
          // resume 失败（如持久化损坏）则退回 create 路径重新开轮
          this.log.warn(`Task [${task.id}] resume 失败，退回 create: ${e.message}`);
        }
      }

      // 3) 全新会话 → create（工作区目录必须先存在，apiProxy 亦如此）
      await mkdir(task.workspaceDir, { recursive: true });

      const createAgent = (sid) => agents.create({
        sessionId: sid,
        ...(agentOptions ? { agentOptions } : {}),
        meta: {
          cwd: task.workspaceDir,
          ...(presetId !== undefined ? { agentPreset: presetId } : {})
        },
        setup: composeSetup,
      });

      let created;
      try {
        created = await createAgent(task.sessionId);
      } catch (e) {
        // 会话 id 撞上 sessions store 内的残留条目（无 agent 句柄、前两步都接不住）：
        // 典型成因 —— 用户在 GUI 侧边栏删除过该会话（文件已进 session-cleaner 回收站，
        // 但 GUI 打开时的内存条目未随释放），或某次 resume 半途失败留下的现场。
        // 自愈策略：换新 sessionId 重试（原会话文件已不可用，新开一轮无损）。
        if (!/already exists/i.test(String(e?.message || ''))) throw e;
        const oldId = task.sessionId;
        this.tasksBySession.delete(oldId);
        task.sessionId = randomUUID();
        this.tasksBySession.set(task.sessionId, task);
        // 账号粘性会话同步换新：chat 记录的 sessionId 一起更新，
        // 否则下一个 /new 仍会撞同一个残留条目。
        const chat = this.chats.get(task.chatKey);
        if (chat && chat.sessionId === oldId) {
          chat.sessionId = task.sessionId;
        }
        this.log.warn(`Task [${task.id}] 会话 ${oldId} 撞上 store 残留条目（already exists），已换新会话 ${task.sessionId} 自愈重试`);
        this.saveStateThrottled();
        created = await createAgent(task.sessionId);
      }

      task.agent = created.agent;
      task.dispose = created.dispose;
      // 诊断：挂在 agent 自身作用域内接收被吞掉的循环错误
      try {
        created.agent.ctx?.on?.('agent/error', (payload) => {
          this._diag?.(`[agent/error] session=${task.sessionId} ${JSON.stringify(payload)?.slice(0, 900)}`);
        });
      } catch {}
      this._diag?.(`[attach] task=${task.id} agent mounted, sessionId=${task.sessionId}, preset=${presetId ?? 'none'}`);
      this.applySessionTitle(task);
      return true;

    } catch (e) {
      this.log.error(`为 Task [${task.id}] 挂载 DSH Agent 失败:`, e);
      task.status = 'error';
      task.lastError = e.message;
      if (reply) await reply('这边会话没建起来，稍后再试一次').catch(() => {});
      return false;
    }
  }

  /**
   * whenIdle 安全等待：agent/error 后驱动可能不发 turn/end，whenIdle 永不
   * resolve（2026-09-05 事故：LLM 502 后封卷摘要链挂死 3 小时+）。监听
   * agent/status 的 idle 迁移，变 idle 后再等 graceMs 宽限仍未 resolve 就
   * 强制放行，让回合/整理走正常收尾（错误回复、状态复位），链不再挂死。
   */
  awaitIdleSafe(agent, sessionId, graceMs = 10000, hardMs = 30 * 60 * 1000) {
    const idlePromise = agent?.whenIdle ? agent.whenIdle() : Promise.resolve();
    if (!sessionId || typeof this.ctx?.on !== 'function') return idlePromise;
    return new Promise((resolve) => {
      let settled = false;
      let grace = null;
      let hard = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (grace) clearTimeout(grace);
        if (hard) clearTimeout(hard);
        try { dispose(); } catch { /* ignore */ }
        resolve();
      };
      const dispose = this.ctx.on('agent/status', (evt) => {
        const sid = evt?.agent?.session?.id ?? evt?.agent?.id;
        if (sid !== sessionId || evt?.status !== 'idle' || settled || grace) return;
        grace = setTimeout(finish, graceMs);
        if (typeof grace.unref === 'function') grace.unref();
      });
      // 绝对兜底超时：上面唯一放行条件是「收到 idle 事件 + whenIdle resolve」，
      // 若驱动层既不发 idle 也不 resolve whenIdle（正是本方法当初要修的场景变体），
      // 回合会永久挂起——该用户后续所有消息都排在链尾永不执行（表现为「机器人死了
      // 但状态 running」），且每次挂起泄漏一个 agent/status 监听器。
      if (hardMs > 0) {
        hard = setTimeout(() => {
          if (!settled) {
            this.log.warn(`awaitIdleSafe 达到绝对超时 ${hardMs}ms（会话 ${sessionId} 未进入 idle），强制放行以免任务链挂死`);
          }
          finish();
        }, hardMs);
        if (typeof hard.unref === 'function') hard.unref();
      }
      idlePromise.then(finish, finish);
    });
  }

  /**
   * 续聊处理
   */
  async continueTask(task, promptText, reply) {
    const ok = await this.ensureAgentHandle(task, reply);
    if (!ok) return;
    // 原始用户消息（前言注入前）——runTurn 重放依据
    const rawUserText = promptText;
    // 粘性会话续聊：确保沙箱/审批策略在位（自愈换会话或人格切换后重应用）
    await this.applyUserPolicy(task);
    // 会话轮换后的首轮：新会话不带任何历史上下文，重新注入档案摘要锚定
    // （记忆连续性由 PROFILE/soul MD 层承载，这是轮换不丢记忆的关键）
    // 静态规则已迁 AGENTS.md（DSH agent-instructions 自动加载/更新），
    // 部署重锚机制随之退役 —— 用户消息不再被整坨前言污染
    const chat = this.chats.get(task.chatKey);
    if (chat?.reanchor) {
      chat.reanchor = false;
      promptText = (await this.buildTurnPreamble(task.chatKey, { first: true })) + promptText;
    }
    await this.runTurn(task, promptText, reply, rawUserText);
  }

  /**
   * 中断消息重放：dispose 时保存的运行中消息（部署 remount/进程退出打断），
   * 新实例起来后补跑一轮 —— 用户消息不再因部署时机石沉大海。
   * 10 分钟内的才重放（过旧的场景已过时）；文件先清空防二次中断重复补跑。
   */
  async replayPendingMessages() {
    let entries = [];
    try {
      const p = this.getPaths().statePath.replace(/state\.json$/, 'pending-replay.json');
      if (!existsSync(p)) return;
      entries = JSON.parse(await readFile(p, 'utf8'));
      await writeFile(p, '[]', 'utf8');
    } catch (e) {
      this.log.warn(`读取待重放消息失败: ${e.message}`);
      return;
    }
    const fresh = (Array.isArray(entries) ? entries : []).filter(
      (e) => e && e.chatKey && e.text && Date.now() - (e.at || 0) < 10 * 60 * 1000,
    );
    for (const e of fresh) {
      try {
        const chat = this.chats.get(e.chatKey);
        const task = chat?.activeTaskId ? this.tasks.get(chat.activeTaskId) : null;
        if (!task) continue;
        const adapterInst = this.adapters.get(task.adapter || e.adapter);
        if (!adapterInst) continue;
        const target = task.chatTarget || { type: 'private', id: task.chatId };
        const strip = task.adapter !== 'onebot11';
        const reply = async (t) => {
          try { await adapterInst.sendText(target, strip ? stripFaceMarkers(String(t ?? '')) : String(t ?? '')); } catch { /* 重放回复失败不影响补跑 */ }
        };
        this.log.info(`重放中断消息 [${e.chatKey}]: ${String(e.text).slice(0, 50)}`);
        await this.continueTask(task, e.text, reply);
      } catch (err) {
        this.log.warn(`重放消息失败 [${e.chatKey}]: ${err.message}`);
      }
    }
    if (fresh.length > 0) this.log.info(`中断消息重放完成：${fresh.length} 条`);
  }

  /**
   * 会话驱动 runTurn 实现
   * @param {string} rawUserText 原始用户消息（不含前言）—— dispose 重放依据
   */
  runTurn(task, promptText, reply, rawUserText) {
    // 串行 Promise 链保障
    task.chain = task.chain.then(async () => {
      task.status = 'running';
      task.turnStartedAt = Date.now();
      task.lastProgressAt = Date.now();
      task.toolCalls = 0;
      task._turnModelActivity = false;
      if (rawUserText) task._replayText = String(rawUserText).slice(0, 2000);
      task.updatedAt = Date.now();
      this.saveStateThrottled();

      const startEventsCount = this.sessionEvents(task.agent?.session).length;

      // 延迟进度通知：闲聊/短问答一分钟内完成 → 永不打扰，直接回复；
      // 只有真长任务且本轮收到大模型/助手活动事件才在 60 秒后补一条提示
      // （30s 版会在 1 分钟级的正常回合上误触发，出现「琢磨一会儿」说完 27 秒
      // 就交付的打架节奏 —— 2026-09-06 01:05 事故）
      let slowNotifyTimer = null;
      if (this.config.turnStartNotify && reply) {
        slowNotifyTimer = setTimeout(() => {
          if (task.status === 'running') {
            const hasActivity = Boolean(task._turnModelActivity || this._hasTurnModelActivity(task.agent?.session, startEventsCount));
            if (hasActivity) {
              reply('这个得琢磨一会儿，弄完就回你').catch(() => {});
              this.markOutbound(task);
            }
          }
        }, 60000);
        if (typeof slowNotifyTimer.unref === 'function') slowNotifyTimer.unref();
      }

      const sessions = this.ctx.get('sessions');

      // 本轮错误收集清零（agent/error 监听器写入，用于坏会话自愈判定）
      task._turnErrors = [];

      try {
        // 时间锚：用户消息前标注到达时刻的现实时间（onMessage 存入；重放等直连
        // 路径无锚或已过期则现场补 —— 间隔按 chat 上一条消息算）。模型的时间感
        // 随现实走，不停留在上条消息的时刻。
        const cached = this._timeAnchors.get(task.chatKey);
        this._timeAnchors.delete(task.chatKey);
        const timeAnchor = (cached && Date.now() - cached.at < 10 * 60 * 1000)
          ? cached.anchor
          : this.buildTimeAnchor({ lastInboundAt: this.chats.get(task.chatKey)?.lastInboundAt });
        // 待发文件轻量标注（有攒下的成品才出现，一行）：完整守则（时机判断/
        // [发文件:] 语法）在 AGENTS.md，这里只报当前清单
        const pendingBrief = await this.pendingTrayBrief(task.chatKey);
        const userMsg = makeUserMessage(`${timeAnchor}${pendingBrief}${promptText}`);
        this._diag?.(`[turn] task=${task.id} followup 前事件数=${this.sessionEvents(task.agent.session).length}, phase=${task.agent.phase?.kind ?? '?'}`);
        task.agent.followup(userMsg);
        this._diag?.(`[turn] task=${task.id} followup 已提交, inbox pending=${task.agent.inbox?.hasPending ?? '?'}`);

        // 诊断采样：头 6 秒每 500ms 记录事件数与 phase（agent 句柄可能在采样期
        // 内被 dispose 置空 —— 防御性退出，否则定时器里裸读 .session 会崩）
        let n = 0;
        const sampler = setInterval(() => {
          n++;
          if (!task.agent) { clearInterval(sampler); return; }
          this._diag?.(`[sample] task=${task.id} t=${n * 0.5}s events=${this.sessionEvents(task.agent.session).length} phase=${task.agent.phase?.kind ?? '?'} status=${task.agent.status ?? '?'}`);
          if (n >= 12) clearInterval(sampler);
        }, 500);

        // 超时保护
        if (this.config.turnTimeoutMs > 0) {
          const timeout = setTimeout(() => {
            if (task.status === 'running' && task.agent) {
              task.agent.cancel('timeout');
            }
          }, this.config.turnTimeoutMs);

          await this.awaitIdleSafe(task.agent, task.sessionId);
          clearTimeout(timeout);
        } else {
          await this.awaitIdleSafe(task.agent, task.sessionId);
        }

        if (sessions && task.agent.session) {
          await sessions.flush(task.agent.session);
        }

        // 1. 提取本轮生成/操作的图片与发件盘文件（只提取不发送 —— 发送顺序见下方「先文后图」）
        const turnImages = await this.extractTurnImages(task, startEventsCount);
        const adapterInst = this.adapters.get(task.adapter);
        const target = task.chatTarget || { type: 'private', id: task.chatId };

        const { sendable: trayFiles, skipped: skippedFiles } = await this.extractTurnFiles(task);
        // 发件盘拆分：本轮新写入 → 自动发（用户当场要的，立即交付）；
        // 之前攒下的 → 不自动发，模型在回复末尾标注 [发文件:名] 才发 ——
        // 文件什么时候发是社交判断（2026-09-06 01:50 事故：深夜陪伴「我想看看你」
        // 的时刻自动甩出攒下的考试文件，情感氛围断崖），交付时机交给模型。
        const sameTurnFiles = trayFiles.filter((f) => f.mtime > task.turnStartedAt - 200);
        const deferredFiles = trayFiles.filter((f) => f.mtime <= task.turnStartedAt - 200);

        // 2. 提取本回合最终回复文本并做宿主路径脱敏（仅本回合窗口 ——
        //    断联/意外结束零产出时返回空，绝不回捞上一轮的旧回复）
        const rawFinalText = this.extractFinalText(task.agent.session, startEventsCount);
        let finalText = this.sanitizeHostPaths(rawFinalText, task.workspaceDir, turnImages);
        const tailEvents = this.sessionEvents(task.agent.session);
        this._diag?.(`[turn] task=${task.id} whenIdle 完成 events=${tailEvents.length} finalText=${JSON.stringify((finalText || '').slice(0, 200))}`);
        const evTypes = tailEvents.slice(-8).map((e) => e.type);
        this._diag?.(`[turn] task=${task.id} 尾部事件类型: ${evTypes.join(',')}`);

        // 3. 坏会话自愈：零输出 + 模型源失效类错误（如粘性会话持久化了已不存在的
        // provider —— resume 沿用旧选择，第一步 LLM 调用即 NO_ADAPTER）→
        // 弃旧会话，原工作区重建新会话并重跑本轮（promptText 已含档案前言），用户无感。
        // _rebuildCount 防递归：重建后仍失败则走正常空回复兜底。
        // 关键：不能 return await 重跑 —— 重跑体挂在同一条 chain 上，要等本回调
        // 完成才执行，而本回调又在等重跑完成 → 循环等待死锁（重跑体永不执行）。
        // 正确做法：追加到链尾后直接 return，让链自然推进。
        const adapterFail = (task._turnErrors || []).some((e) => e.code === 'NO_ADAPTER' || /no adapter registered/i.test(e.message));
        if (!finalText && adapterFail && (task._rebuildCount || 0) < 1) {
          task._rebuildCount = (task._rebuildCount || 0) + 1;
          this.log.warn(`坏会话自愈 [${task.id}]: 模型源失效（${(task._turnErrors[0]?.message || '').slice(0, 120)}），重建会话后重跑本轮`);
          const rebuilt = await this.rebuildSession(task);
          if (rebuilt) {
            if (slowNotifyTimer) clearTimeout(slowNotifyTimer);
            this.runTurn(task, promptText, reply, rawUserText).catch(() => {});
            return;
          }
        }

        task.status = 'idle';
        task.updatedAt = Date.now();
        this.saveStateThrottled();

        if (slowNotifyTimer) clearTimeout(slowNotifyTimer);

        // 4. 模型标注的交付文件：[发文件:名称]（可多条）—— 只对攒下的待发文件
        // 生效（本轮新写的本来就自动发）。标注即发，不标继续攒；标注本身不出现在
        // 用户可见的正文里（剥离后再发送）。
        const fileMarks = this.parseFileMarkers(finalText || '');
        if (fileMarks.names.length > 0) finalText = fileMarks.text;
        const markedFiles = this.matchMarkedFiles(fileMarks.names, deferredFiles);
        // 单轮出站上限 5 个（同轮文件优先，标注交付的其次 —— 撕开 extract 的
        // mtime 截断，防攒下的旧文件把本轮新文件挤出名额）
        const turnFiles = [...sameTurnFiles, ...markedFiles].slice(0, 5);

        // 5. 先文后图：文字先到，停顿 1-3 秒再给图/文件 —— 拟人节奏（人也是
        // 回完话再去翻照片、传文件）。纯图无文时不等待。纯媒体轮（只发图/文件
        // 没正文 —— 标注交付或图轮）不触发「没接上话」兜底。
        if (reply) {
          const mediaOnly = turnImages.length > 0 || turnFiles.length > 0;
          const noTextFallback = mediaOnly ? null : '咦，这轮没接上话，再发一次试试？';
          if (finalText || noTextFallback) {
            const delivered = await this.sendReplyBurst(reply, finalText || noTextFallback);
            if (delivered) {
              task._lastDeliveredText = (finalText || noTextFallback).trim(); // 非回合推送防重锚
              this.markOutbound(task);
            } else {
              // 未送达就不写防重锚：否则这段内容被永久标记为「已发过」而失去重发机会
              this.log.warn(`Task [${task.id}] 回复正文未送达，已跳过交付锚记以便重试`);
            }
          }
        }
        const hasMedia = turnImages.length > 0 || turnFiles.length > 0;
        if (hasMedia && (finalText || '').trim()) {
          await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 1500)));
        }

        // 5.5 图片出站
        let sendImageFailures = 0;
        const sentImages = [];

        if (turnImages.length > 0) {
          for (const img of turnImages) {
            let sent = false;
            if (adapterInst && typeof adapterInst.sendImage === 'function') {
              try {
                const res = await adapterInst.sendImage(target, img.path);
                if (res && res.ok !== false) {
                  sent = true;
                  sentImages.push(img);
                  this.log.info(`已成功向 [${task.chatKey}] 发送图片: ${img.filename}`);
                  this._diag?.(`[image] task=${task.id} image sent: ${img.path}`);
                } else {
                  this.log.warn(`发送图片失败 [${task.chatKey}]: ${res?.error || 'unknown'}`);
                }
              } catch (e) {
                this.log.error(`发送图片异常 [${task.chatKey}]:`, e);
              }
            }
            if (!sent) {
              sendImageFailures++;
            }
          }
        }

        // 5.6 发件盘文件出站
        let fileSendFailures = 0;
        const sentFiles = [];
        if (turnFiles.length > 0) {
          for (const f of turnFiles) {
            let sent = false;
            if (adapterInst && typeof adapterInst.sendFile === 'function') {
              try {
                const res = await adapterInst.sendFile(target, f.path, { name: f.filename });
                if (res && res.ok !== false) {
                  sent = true;
                  sentFiles.push(f);
                  this.log.info(`已成功向 [${task.chatKey}] 发送文件: ${f.filename}`);
                  this._diag?.(`[file] task=${task.id} file sent: ${f.path}`);
                } else {
                  this.log.warn(`发送文件失败 [${task.chatKey}]: ${res?.error || 'unknown'}`);
                }
              } catch (e) {
                this.log.error(`发送文件异常 [${task.chatKey}]:`, e);
              }
            }
            if (!sent) fileSendFailures++;
          }
          // 发送成功 → 登记台账（未登记的文件下轮还会尝试，已登记的不再重发）
          for (const f of sentFiles) this.markFileSent(task, f);
        }

        // 6. 发送失败/超限的补充说明（媒体发出之后的跟进消息）
        const followUps = [];
        if (sendImageFailures > 0 && turnImages.length > 0 && sentImages.length === 0) {
          const names = turnImages.map((i) => i.filename).join(', ');
          followUps.push(`图弄好了（${names}），但这条通道发图失败，你再说一声我重发一次。`);
        }
        if (fileSendFailures > 0 && turnFiles.length > 0 && sentFiles.length === 0) {
          const names = turnFiles.map((f) => f.filename).join(', ');
          followUps.push(`文件弄好了（${names}），但这条通道发文件没成功，我先存着，需要的话我把内容直接贴给你`);
        }
        if (skippedFiles.length > 0 && turnFiles.length > 0) {
          // 只提示本轮实际要发却被拦的（攒着未标注的 deferred 不提示）
          const activeNames = new Set(turnFiles.map((f) => f.filename.toLowerCase()));
          const activeSkipped = skippedFiles.filter((f) => activeNames.has(String(f.filename).toLowerCase()));
          const tooBig = activeSkipped.filter((f) => f.reason === 'oversize');
          const tooMany = activeSkipped.filter((f) => f.reason === 'count');
          const hints = [];
          if (tooBig.length > 0) {
            hints.push(`${tooBig.map((f) => f.filename).join(', ')} 太大（超过 20MB 这条通道发不动），我留着，需要的话拆开发`);
          }
          if (tooMany.length > 0) {
            hints.push(`一次最多带 5 个文件，${tooMany.map((f) => f.filename).join(', ')} 没发完，你再说一声我接着发`);
          }
          if (hints.length > 0) followUps.push(hints.join('；'));
        }
        if (followUps.length > 0 && reply) {
          await reply(followUps.join('\n\n')).catch(() => {});
          this.markOutbound(task);
        }

        // 回合完成 → 节流判定是否需要后台记忆整理（fire-and-forget，不打扰对话）
        this.maybeConsolidate(task).catch(() => {});

      } catch (e) {
        task.status = 'error';
        task.lastError = String(e?.message || e);
        task.updatedAt = Date.now();
        this.saveStateThrottled();
        if (slowNotifyTimer) clearTimeout(slowNotifyTimer);
        // 详细错误只进本地日志；用户侧通用化，不回传宿主路径/系统细节
        this.log.error(`Task [${task.id}] 执行失败: ${task.lastError}`);
        this._diag?.(`[turn] task=${task.id} 异常: ${task.lastError}\n${String(e?.stack || '').slice(0, 1500)}`);

        if (reply) {
          await reply('刚才出了点小问题，稍后再试一次，或者换个说法跟我说').catch(() => {});
        }
      }
    });

    return task.chain;
  }

  /**
   * 坏会话重建：dispose 旧 agent → 换新 sessionId（原工作区不变）→
   * create 全新会话 → 重放沙箱策略。会话历史丢失，但专用工作区内的
   * PROFILE/soul 等长期记忆不依赖会话历史，无实际损失。
   */
  async rebuildSession(task, { ignoreConfigModel = true } = {}) {
    try {
      try { await task.dispose?.(); } catch { /* ignore */ }
      task.agent = null;
      task.dispose = null;
      const oldSid = task.sessionId;
      const newSid = randomUUID();
      this.tasksBySession.delete(oldSid);
      task.sessionId = newSid;
      this.tasksBySession.set(newSid, task);
      const chat = this.chats.get(task.chatKey);
      if (chat) {
        chat.sessionId = newSid;
        this.saveStateThrottled();
      }
      task._turnErrors = [];
      // 默认（自愈场景）强制系统默认模型：config/用户配置的 provider 可能正是
      // 失效源；会话轮换场景传 ignoreConfigModel:false 沿用用户偏好链
      const ok = await this.ensureAgentHandle(task, null, { ignoreConfigModel });
      if (ok) await this.applyUserPolicy(task);
      this._diag?.(`[rebuild] task=${task.id} ${ok ? '成功' : '失败'}: ${oldSid} → ${newSid}`);
      return ok;
    } catch (e) {
      this.log.error(`会话重建失败 [${task.id}]: ${e.message}`);
      return false;
    }
  }

  /**
   * 读取会话事件数组。0.1.2-alpha.4 的 Session 事件 API 是
   * snapshotEvents()（冻结快照，append 后重建）；兼容旧实现暴露的
   * .events / .log 数组。
   */
  sessionEvents(session) {
    if (!session) return [];
    try {
      if (typeof session.snapshotEvents === 'function') return session.snapshotEvents();
      if (Array.isArray(session.events)) return session.events;
      if (Array.isArray(session.log)) return session.log;
    } catch { /* ignore */ }
    return [];
  }

  /**
   * 判断事件是否为明确的大模型/助手活动证据
   * 包含：assistant/chunk、assistant/message、llm/retry、llm/* 等明确模型活动事件
   */
  isModelActivityEvent(event) {
    if (!event || typeof event.type !== 'string') return false;
    const type = event.type;
    return (
      type.startsWith('assistant/') ||
      type.startsWith('llm/') ||
      type === 'tool/call'
    );
  }

  /**
   * 检查会话自指定事件索引后是否存在模型活动事件
   */
  _hasTurnModelActivity(session, startCount = 0) {
    const events = this.sessionEvents(session);
    for (let i = startCount; i < events.length; i++) {
      if (this.isModelActivityEvent(events[i])) return true;
    }
    return false;
  }

  /**
   * 扫描 Session 历史事件提取最终回复文本 —— 只看本回合窗口（自 startEventsCount 起）。
   * 不限定窗口的话：模型断联 / 会话意外结束 → 本轮零产出 → 逆序捞到的是上一轮的
   * 旧回复，被当成本轮最终回复重推给用户（2026-09-06 反馈）；且非空文本还会
   * 躲过坏会话自愈判定（其只认空回复）。窗口内无产出 → 返回 ''，由上层走
   * 自愈重跑 / 兜底话术。
   */
  extractFinalText(session, startEventsCount = 0) {
    const events = this.sessionEvents(session);
    if (!events.length) return '';

    let text = '';
    // 逆序查找本回合最后一个 assistant/message 类型的事件
    const floor = Math.max(0, startEventsCount);
    for (let i = events.length - 1; i >= floor; i--) {
      const ev = events[i];
      if (ev.type === 'assistant/message' && ev.data?.message?.content) {
        const content = ev.data.message.content;
        if (Array.isArray(content)) {
          text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        } else if (typeof content === 'string') {
          text = content;
        }
        if (text) break;
      }
    }
    // 剥离 DSML 控制标签（模型偶发把 <｜｜DSML｜｜…> 协议标签当正文输出）
    text = text.replace(/<｜｜DSML｜｜[^>]*>[^<]*<\/｜｜DSML｜｜[^>]*>/g, '');
    text = text.replace(/<\/?｜｜DSML｜｜[^>]*>/g, '');
    return text.trim();
  }

  /**
   * 提取「发件盘」（工作区 files/ 目录）待发文件 —— 文件出站附件。
   * 发件盘是显式交付约定：模型把要发给用户的成品文件写进 files/，网关在回合
   * 收尾时把「未发送过」的文件作为附件发出；记忆与内部数据不放这里，天然
   * 杜绝误发 PROFILE/soul 等。
   * 判定依据是发送台账（chat.sentFiles: 路径 → 已发版本 mtime），不是回合开始
   * 时间 —— 2026-09-06 事故：后台 subagent 提前落盘的 PDF 比回合开始早 2 分钟，
   * mtime 窗口把模型承诺「附在这条消息里」的文件漏发（交付幻觉）。台账语义下
   * 后台提前/延后落盘、重放回合引用早前文件都能正确发出。
   * 大小上限 20MB：2026-09-05 实测 NapCat base64 单帧 —— 20MB 11.9s 稳定，
   * 50MB 静默丢弃（300s 无响应）；单轮最多 5 个。超限/超额进 skipped 由
   * 调用方生成文字提示，避免用户干等 120s 超时。
   * @returns {{ sendable: Array<{path,filename,size,mtime}>, skipped: Array<{filename,size,reason}> }}
   */
  async extractTurnFiles(task, { maxBytes = 20 * 1024 * 1024, maxCount = 20, freshMs = 7 * 24 * 3600 * 1000 } = {}) {
    const empty = { sendable: [], skipped: [] };
    if (!task?.workspaceDir) return empty;
    const trayDir = join(resolve(task.workspaceDir), 'files');
    if (!existsSync(trayDir)) return empty;
    const chat = this.chats.get(task.chatKey);
    const sent = (chat && chat.sentFiles && typeof chat.sentFiles === 'object') ? chat.sentFiles : {};
    let entries;
    try {
      entries = await readdir(trayDir, { withFileTypes: true, recursive: true });
    } catch { return empty; }
    const sendable = [];
    const skipped = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      // Dirent.parentPath/.path 已是绝对父目录（root 条目 = trayDir 本身）
      const full = join(e.parentPath || e.path || trayDir, e.name);
      let s;
      try { s = await stat(full); } catch { continue; }
      if (!s.isFile() || s.size <= 0) continue;
      if (sent[full] === s.mtimeMs) continue;            // 同版本已发过
      if (Date.now() - s.mtimeMs > freshMs) continue;    // 陈年旧档不自动发
      if (s.size > maxBytes) { skipped.push({ filename: e.name, size: s.size, reason: 'oversize' }); continue; }
      sendable.push({ path: full, filename: e.name, size: s.size, mtime: s.mtimeMs });
    }
    sendable.sort((a, b) => a.mtime - b.mtime);
    const seenNames = new Set(); // 上传名去重（不同子目录同名文件保留最早写入的）
    const deduped = sendable.filter((f) => {
      const k = f.filename.toLowerCase();
      if (seenNames.has(k)) return false;
      seenNames.add(k);
      return true;
    });
    const out = deduped.slice(0, maxCount);
    for (const f of deduped.slice(maxCount)) skipped.push({ filename: f.filename, size: f.size, reason: 'count' });
    return { sendable: out, skipped };
  }

  /**
   * 文件发送成功后登记台账（chat.sentFiles: 路径 → 已发 mtime）——
   * 下轮 extractTurnFiles 依据它跳过已发版本；文件被改写（mtime 变化）会重新发送。
   * 台账只保留最近 200 条防 state.json 膨胀。
   */
  markFileSent(task, file) {
    const chat = this.chats.get(task?.chatKey);
    if (!chat) return;
    if (!chat.sentFiles || typeof chat.sentFiles !== 'object') chat.sentFiles = {};
    chat.sentFiles[file.path] = file.mtime;
    const keys = Object.keys(chat.sentFiles);
    if (keys.length > 200) {
      for (const k of keys.slice(0, keys.length - 200)) delete chat.sentFiles[k];
    }
    this.saveStateThrottled();
  }

  /**
   * 待发文件轻量标注（runTurn 逐条注入，有攒下的成品才出现）：
   * 一行列出清单 + 一句标注语法提示。完整交付守则（时机判断）在 AGENTS.md。
   */
  async pendingTrayBrief(chatKey) {
    try {
      const pend = await this.pendingTrayFiles(chatKey);
      if (pend.length === 0) return '';
      const list = pend.map((f) => {
        if (f.oversize) return `${f.filename}（超20MB发不出）`;
        const mb = f.size >= 1024 * 1024;
        return `${f.filename}（${(f.size / (mb ? 1024 * 1024 : 1024)).toFixed(mb ? 1 : 0)}${mb ? 'MB' : 'KB'}）`;
      }).join('、');
      return `（待发文件：${list} —— 要交付就在回复末尾标 [发文件:文件名]，时机你判断）`;
    } catch {
      return '';
    }
  }

  /**
   * 解析回复末尾的交付标注 [发文件:名称]（可多条）—— 剥离标注后的正文 + 标注名单。
   * 标注本身不出现在用户可见的消息里。
   */
  parseFileMarkers(text) {
    const names = [];
    const stripped = String(text || '').replace(/\[发文件[:：]([^\[\]\n]{1,120})\]/g, (_, n) => {
      const name = String(n).trim();
      if (name) names.push(name);
      return '';
    });
    // 清掉标注行残留的空行（标注独占一行时剥离后留空洞）
    return { names, text: stripped.replace(/^[ \t]+\n/gm, '').replace(/\n{3,}/g, '\n\n').trim() };
  }

  /**
   * 标注名 → 待发文件匹配（全名 / 文件名包含 / 主干包含，大小写不敏感；
   * 一个标注只吃一个文件，防止同名模糊匹配重复占用）
   */
  matchMarkedFiles(names, deferred) {
    if (!Array.isArray(names) || !Array.isArray(deferred) || names.length === 0 || deferred.length === 0) return [];
    const stem = (fn) => String(fn).replace(/\.[^.]+$/, '').toLowerCase();
    const used = new Set();
    const matched = [];
    for (const n of names) {
      const want = String(n).trim().toLowerCase();
      if (!want || want.length < 2) continue; // 单字符太泛，不匹配
      const idx = deferred.findIndex((f, i) => !used.has(i) && (
        f.filename.toLowerCase() === want
        || f.filename.toLowerCase().includes(want)
        || want.includes(stem(f.filename))
        || stem(f.filename).includes(want)
      ));
      if (idx >= 0) {
        used.add(idx);
        matched.push(deferred[idx]);
      }
    }
    return matched;
  }

  /**
   * 待发文件清单（前言注入用）：发件盘里未发送过且 7 天内新写入的成品。
   * @returns {Array<{filename,size,oversize}>} 最多 10 条，新写入在前
   */
  async pendingTrayFiles(chatKey, { freshMs = 7 * 24 * 3600 * 1000, max = 10 } = {}) {
    try {
      const chat = this.chats.get(chatKey);
      if (!chat?.workspaceDir) return [];
      const trayDir = join(resolve(chat.workspaceDir), 'files');
      if (!existsSync(trayDir)) return [];
      const sent = (chat.sentFiles && typeof chat.sentFiles === 'object') ? chat.sentFiles : {};
      const entries = await readdir(trayDir, { withFileTypes: true, recursive: true });
      const out = [];
      for (const e of entries) {
        if (!e.isFile()) continue;
        const full = join(e.parentPath || e.path || trayDir, e.name);
        let s;
        try { s = await stat(full); } catch { continue; }
        if (!s.isFile() || s.size <= 0) continue;
        if (sent[full] === s.mtimeMs) continue;
        if (Date.now() - s.mtimeMs > freshMs) continue;
        out.push({ filename: e.name, size: s.size, mtime: s.mtimeMs, oversize: s.size > 20 * 1024 * 1024 });
      }
      out.sort((a, b) => b.mtime - a.mtime);
      return out.slice(0, max).map(({ filename, size, oversize }) => ({ filename, size, oversize }));
    } catch {
      return [];
    }
  }

  /**
   * 提取本轮（自 startEventsCount 起）由工具生成或查看的图片文件
   * 严格保障安全性：只返回真实存在、符合图片扩展名、在合法范围且属于本轮操作的图片
   * 另含工作区 mtime 兜底扫描 —— subagent/后台生成的图片不经过主会话事件，
   * 事件扫描捡不到（2026-09-06 事故：自拍由 subagent 写入 generated/，
   * 模型说「刚拍给你看的」照片却没发出去）。
   */
  async extractTurnImages(task, startEventsCount = 0) {
    const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);
    const candidates = new Set();

    // 0. 工作区 mtime 兜底扫描：本轮新落盘的图片文件直接视为本轮产物
    //（files/ 是文件发件盘另有台账机制、memes/soul/cards 是人设资产，均不在此列）
    if (task?.workspaceDir && task.turnStartedAt) {
      try {
        const wsRoot = resolve(task.workspaceDir);
        const since = task.turnStartedAt - 200; // 容忍毫秒级时钟偏移
        const EXCLUDE_DIRS = new Set(['files', 'memes', 'soul', 'cards', '.dsh', 'node_modules', 'data']);
        const wsEntries = await readdir(wsRoot, { withFileTypes: true, recursive: true });
        for (const de of wsEntries) {
          if (!de.isFile()) continue;
          const ext = extname(de.name).toLowerCase();
          if (!IMAGE_EXTS.has(ext) || ext === '.svg') continue; // svg 渲染不了，不走图通道
          const relParts = (de.parentPath || de.path || wsRoot)
            .slice(wsRoot.length).split(/[\\/]+/).filter(Boolean);
          if (relParts.some((p) => EXCLUDE_DIRS.has(p.toLowerCase()))) continue;
          let wsStat;
          try { wsStat = await stat(join(de.parentPath || de.path || wsRoot, de.name)); } catch { continue; }
          if (!wsStat.isFile() || wsStat.size <= 0 || wsStat.mtimeMs < since) continue;
          candidates.add(join(de.parentPath || de.path || wsRoot, de.name));
        }
      } catch { /* 工作区扫描失败不阻塞 */ }
    }

    if (!task?.agent?.session) return this._resolveImageCandidates(candidates, task, IMAGE_EXTS);
    const events = this.sessionEvents(task.agent.session);
    if (!events.length) return this._resolveImageCandidates(candidates, task, IMAGE_EXTS);

    // 1. 扫描本轮所有事件（从 startEventsCount 开始）
    const scanStart = Math.max(0, startEventsCount);
    for (let i = scanStart; i < events.length; i++) {
      const ev = events[i];
      if (!ev) continue;

      // 1.1 tool/call 中的参数扫描
      if (ev.type === 'tool/call' && ev.data) {
        let args = ev.data.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch {}
        }
        if (args && typeof args === 'object') {
          for (const key of ['file_path', 'path', 'output_file', 'output_path', 'target_file', 'TargetFile', 'image_path', 'imagePath']) {
            if (typeof args[key] === 'string' && args[key].trim()) {
              candidates.add(args[key].trim());
            }
          }
        }
      }

      // 1.2 tool/result 中的 content 结构与文本扫描
      if (ev.type === 'tool/result' && ev.data?.message?.content) {
        const content = ev.data.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block) continue;
            if (block.type === 'image' && block.attachment?.name) {
              candidates.add(block.attachment.name);
            }
            if (block.type === 'text' && typeof block.text === 'string') {
              const pathMatches = block.text.matchAll(/<path>([\s\S]*?)<\/path>/gi);
              for (const m of pathMatches) {
                if (m[1]) candidates.add(m[1].trim());
              }
              this._collectPathMatches(block.text, candidates);
            }
          }
        } else if (typeof content === 'string') {
          this._collectPathMatches(content, candidates);
        }
      }

      // 1.3 assistant/message 中的 Markdown 图片或路径
      if (ev.type === 'assistant/message' && ev.data?.message?.content) {
        const content = ev.data.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'text' && typeof block.text === 'string') {
              this._collectMarkdownImages(block.text, candidates);
            }
          }
        } else if (typeof content === 'string') {
          this._collectMarkdownImages(content, candidates);
        }
      }
    }

    // 2. 候选路径过滤与安全性验证
    return this._resolveImageCandidates(candidates, task, IMAGE_EXTS);
  }

  /**
   * 图片候选路径的过滤与安全验证（工作区/临时目录白名单、25MB 上限、去重）
   */
  async _resolveImageCandidates(candidates, task, IMAGE_EXTS) {
    const validImages = [];
    const seenResolved = new Set();
    const workspace = task?.workspaceDir ? resolve(task.workspaceDir) : null;

    for (let rawPath of candidates) {
      if (!rawPath || typeof rawPath !== 'string') continue;
      rawPath = rawPath.replace(/^[(`"'\s<]+|[)`"'\s>]+$/g, '');
      rawPath = rawPath.replace(/^file:\/\/\/?/i, '');
      if (!rawPath) continue;

      const ext = extname(rawPath).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) continue;

      let fullPath = resolve(workspace || process.cwd(), rawPath);
      const key = fullPath.toLowerCase();
      if (seenResolved.has(key)) continue;

      try {
        const s = await stat(fullPath);
        if (!s.isFile() || s.size <= 0) continue;
        if (s.size > 25 * 1024 * 1024) continue; // 25MB 上限

        const inWorkspace = workspace && (fullPath.startsWith(workspace) || fullPath.toLowerCase().startsWith(workspace.toLowerCase()));
        const isScratchOrTemp = /antigravity-cli[\\/]scratch|dsh-home|Temp|tmp/i.test(fullPath);

        if (!inWorkspace && !isScratchOrTemp) {
          // 不在合法安全区内的外部系统路径直接拒绝
          continue;
        }

        seenResolved.add(key);
        validImages.push({
          path: fullPath,
          filename: basename(fullPath),
          size: s.size,
          ext,
        });
      } catch {}
    }

    return validImages;
  }

  /**
   * 从文本中提取符合图片特征的路径字符串
   */
  _collectPathMatches(text, candidateSet) {
    if (!text || typeof text !== 'string') return;
    const winRe = /(?:[a-zA-Z]:[\\/][^\r\n`"'<>|?*]+?\.(?:png|jpg|jpeg|webp|gif|bmp))/gi;
    const unixRe = /(?:\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.(?:png|jpg|jpeg|webp|gif|bmp))/gi;
    const relRe = /(?:^|[\s`"'(])([a-zA-Z0-9_-]+\.(?:png|jpg|jpeg|webp|gif|bmp))(?=[\s`"')\]]|$)/gi;

    for (const m of text.matchAll(winRe)) candidateSet.add(m[0].trim());
    for (const m of text.matchAll(unixRe)) candidateSet.add(m[0].trim());
    for (const m of text.matchAll(relRe)) candidateSet.add(m[1].trim());
  }

  /**
   * 从 Markdown 中提取图片链接中的路径
   */
  _collectMarkdownImages(text, candidateSet) {
    if (!text || typeof text !== 'string') return;
    const mdImgRe = /!\[.*?\]\((file:\/\/\/)?([^\)]+?\.(?:png|jpg|jpeg|webp|gif|bmp))\)/gi;
    for (const m of text.matchAll(mdImgRe)) {
      if (m[2]) candidateSet.add(m[2].trim());
    }
    this._collectPathMatches(text, candidateSet);
  }

  /**
   * 清洗与脱敏文本中的宿主绝对路径，防止暴露宿主内部系统结构
   */
  sanitizeHostPaths(text, workspaceDir, images = []) {
    if (!text || typeof text !== 'string') return '';

    let out = text;

    if (Array.isArray(images)) {
      for (const img of images) {
        if (!img || !img.path || !img.filename) continue;
        const pWin = img.path;
        const pUnix = img.path.replace(/\\/g, '/');
        out = out.replaceAll(pWin, img.filename);
        out = out.replaceAll(pUnix, img.filename);
      }
    }

    if (workspaceDir) {
      const wsWin = workspaceDir;
      const wsUnix = workspaceDir.replace(/\\/g, '/');
      out = out.replaceAll(wsWin + '\\', '');
      out = out.replaceAll(wsWin + '/', '');
      out = out.replaceAll(wsWin, '');
      out = out.replaceAll(wsUnix + '/', '');
      out = out.replaceAll(wsUnix, '');
    }

    out = out.replace(/(?:[a-zA-Z]:[\\/][^\r\n`"'<>|?*]+?[\\/])([^\r\n`"'<>|?*\\/]+\.[a-zA-Z0-9]{1,8})/g, '$1');
    out = out.replace(/(?:\/(?:Users|home|root|var|tmp|etc)[^\r\n`"'<>|?*]+?\/)([^\r\n`"'<>|?*\\/]+\.[a-zA-Z0-9]{1,8})/g, '$1');
    out = out.replace(/- \*\*(?:路径|文件路径|文件位置)\*\*：`([^`]+)`/g, '- **保存文件**：`$1`');

    return out.trim();
  }

  /**
   * /status 命令处理
   */
  async handleStatus({ chatKey, taskIdArg, reply }) {
    let task = null;
    if (taskIdArg) {
      task = this.tasks.get(taskIdArg);
    } else {
      const chat = this.chats.get(chatKey);
      if (chat?.activeTaskId) {
        task = this.tasks.get(chat.activeTaskId);
      }
    }

    if (!task) {
      await reply('未找到相关任务。使用 /list 查看所有任务或 /new 创建新任务。').catch(() => {});
      return;
    }

    const duration = task.turnStartedAt > 0 ? `${Math.floor((Date.now() - task.turnStartedAt) / 1000)}s` : '未开始';
    const lastTail = task.lastAssistantText ? task.lastAssistantText.slice(-200) : '无';

    const info = [
      `任务状态 [${task.id}]`,
      `• 标题: ${task.title}`,
      `• 状态: ${task.status}`,
      `• 运行时间: ${duration}`,
      task.todoSummary ? `• 进度: ${this.todoHuman(task.todoSummary)}` : null,
      `• 尾部输出: ${lastTail}`
    ].filter(Boolean).join('\n');

    await reply(info).catch(() => {});
  }

  /**
   * /list 命令处理：显示当前 chat 最近 10 个任务
   */
  async handleList({ chatKey, reply }) {
    const chatTasks = Array.from(this.tasks.values())
      .filter((t) => t.chatKey === chatKey)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 10);

    if (chatTasks.length === 0) {
      await reply('当前聊天暂无任何任务，发送 /new 创建一个。').catch(() => {});
      return;
    }

    const lines = chatTasks.map((t) => {
      const activeFlag = this.chats.get(chatKey)?.activeTaskId === t.id ? ' (当前)' : '';
      return `• [${t.id}] ${t.status.toUpperCase()}${activeFlag} — ${t.title}`;
    });

    await reply(`当前聊天的任务（近 10 个）：\n${lines.join('\n')}`).catch(() => {});
  }

  /**
   * /stop 命令处理
   */
  async handleStop({ chatKey, taskIdArg, reply }) {
    let task = null;
    if (taskIdArg) {
      task = this.tasks.get(taskIdArg);
    } else {
      const chat = this.chats.get(chatKey);
      if (chat?.activeTaskId) {
        task = this.tasks.get(chat.activeTaskId);
      }
    }

    if (!task) {
      await reply('未找到要停止的任务。').catch(() => {});
      return;
    }

    // 粘性会话：同账号多个任务共享一个 agent。仅当该任务是其 chat 的当前
    // 活跃任务时才 cancel（否则会误杀共享 agent 上属于活跃任务的进行中轮次）。
    const taskChat = this.chats.get(task.chatKey);
    const isActiveTask = taskChat?.activeTaskId === task.id;
    if (task.agent && isActiveTask) {
      try {
        task.agent.cancel('用户远程停止');
      } catch (e) {
        this.log.warn('取消 agent 抛错:', e);
      }
    }

    task.status = 'stopped';
    this.saveStateThrottled();
    await reply(`停了，任务 [${task.id}] 已经停掉`).catch(() => {});
  }

  /**
   * /switch 命令处理
   */
  async handleSwitch({ chatKey, taskIdArg, reply }) {
    if (!taskIdArg) {
      await reply('用法: /switch <taskId>').catch(() => {});
      return;
    }

    const task = this.tasks.get(taskIdArg);
    if (!task || task.chatKey !== chatKey) {
      await reply(`未在此聊天找到 ID 为 "${taskIdArg}" 的任务。`).catch(() => {});
      return;
    }

    let chat = this.chats.get(chatKey) || {};
    chat.activeTaskId = task.id;
    this.chats.set(chatKey, chat);
    this.saveStateThrottled();

    await reply(`切好了，现在活跃任务是 [${task.id}]（${task.title}）`).catch(() => {});
  }

  /**
   * /桌面 命令：立即拍一张当前桌面截图发回当前聊天。
   * 依赖 screenWatch（desktopWatch.enabled）；未启用时提示。
   */
  async handleDesktopShot({ chatKey, adapter, chatId, isGroup, reply }) {
    if (!this.screenWatch) {
      await reply('桌面监控没开（面板里 desktopWatch.enabled 打开后才能发桌面截图）。').catch(() => {});
      return;
    }
    if (this.screenWatch.status && this.screenWatch.status().manualCommand === false) {
      await reply('桌面截图命令已被管理员停用（manualCommand=false）。').catch(() => {});
      return;
    }
    await reply('稍等，拍一张…').catch(() => {});
    try {
      // 现拍现发：向捕获进程发 shot 指令等新文件，不吃上一周期的存货
      const shot = await this.screenWatch.requestShot(25000);
      if (!shot) {
        await reply('这会儿拍不出来（捕获进程没在产出），稍后再试。').catch(() => {});
        return;
      }
      // -L 文件名标记 = 锁屏帧（捕获端改抓应用窗口实时画面 / 回退最后可用帧）
      const isLockedShot = /-L\.png$/i.test(shot.split(/[\\/]/).pop() || '');
      if (isLockedShot) {
        await reply('🔒 屏幕处于锁定状态——这是当前桌面应用的实时画面：').catch(() => {});
      }
      const adapterInst = this.adapters.get(adapter);
      const target = { type: isGroup ? 'group' : 'private', id: String(chatId) };
      if (adapterInst && typeof adapterInst.sendImage === 'function') {
        const res = await adapterInst.sendImage(target, shot);
        if (res && res.ok !== false) return;
      }
      await reply('截图拍好了，但这条通道发图失败，稍后再试。').catch(() => {});
    } catch (e) {
      this.log.warn(`/桌面 截图失败 [${chatKey}]: ${e.message}`);
      await reply('截图出了点问题，稍后再试。').catch(() => {});
    }
  }

  /**
   * /pair 命令（别名 /配对、/mobile）：获取手机配对信息与二维码。
   * 依赖 mobileCompanion 服务（dsh-mobile-companion 插件）。
   * 配对信息包含访问令牌，仅限最高权限（全局管理员私聊）获取。
   */
  async handlePair({ adapter, chatId, chatKey, userId, isGroup, reply }) {
    if (isGroup) {
      await reply('配对信息包含访问令牌，不能在群聊中发送，请私聊获取。').catch(() => {});
      return;
    }

    const userRec = this.users?.get(chatKey);
    const persona = userRec ? (PERSONAS[userRec.persona] || PERSONAS[DEFAULT_PERSONA]) : null;
    const confined = !(persona && persona.sandbox === 'danger-full-access'); // fail-closed：persona 为 null（users 未就绪/该 chatKey 未注册）时按受限处理
    if (confined) {
      await reply(`配对信息包含访问令牌，仅限全局管理员使用（当前人格「${persona ? persona.label : '未知'}」受限）。`).catch(() => {});
      return;
    }

    const mc = this.ctx?.get ? this.ctx.get('mobileCompanion') : null;
    if (!mc || typeof mc.pairingInfo !== 'function') {
      await reply('未安装 dsh-mobile-companion 插件，请先在 DSH 插件市场中安装').catch(() => {});
      return;
    }

    let info;
    try {
      info = await mc.pairingInfo();
    } catch (e) {
      this.log.error(`获取手机配对信息失败 [${chatKey}]:`, e);
      await reply(`获取配对信息失败：${e.message || '服务异常'}`).catch(() => {});
      return;
    }

    if (!info) {
      await reply('获取配对信息失败：未返回有效配对数据').catch(() => {});
      return;
    }

    // 1. 发送二维码图片（PNG Buffer，跟随现有发图通道的实现）
    if (info.qrPng) {
      const adapterInst = this.adapters.get(adapter);
      const target = { type: isGroup ? 'group' : 'private', id: String(chatId) };
      if (adapterInst && typeof adapterInst.sendImage === 'function') {
        try {
          const res = await adapterInst.sendImage(target, info.qrPng);
          if (!res || res.ok === false) {
            this.log.warn(`配对二维码发图失败 [${chatKey}]: ${res?.error || 'unknown'}`);
          }
        } catch (e) {
          this.log.error(`配对二维码发图异常 [${chatKey}]:`, e);
        }
      }
    }

    // 2. 附文字消息
    const textMsg = `【DSH 手机配对】主机：${info.name || ''}\n` +
      '1. 手机安装 DSH 手机版后扫码配对\n' +
      `2. 或复制深链：${info.deepLink || ''}\n` +
      `3. 手机浏览器用户：打开 ${info.lanUrl || ''} 后访问 /m/ 进入移动版\n` +
      '令牌即配对凭证，请勿转发给不信任的人。';

    await reply(textMsg).catch(() => {});
  }

  /**
   * /cwd 命令处理（全局管理员人格可自由指定；受限人格锁定专用文件夹）
   */
  async handleCwd({ chatKey, pathArg, reply }) {
    let chat = this.chats.get(chatKey) || {};
    const userRec = this.users?.get(chatKey);
    const persona = userRec ? (PERSONAS[userRec.persona] || PERSONAS[DEFAULT_PERSONA]) : null;
    const confined = !(persona && persona.sandbox === 'danger-full-access'); // fail-closed：persona 为 null（users 未就绪/该 chatKey 未注册）时按受限处理

    if (!pathArg) {
      // 非管理员人格只显示文件夹名，不回显宿主绝对路径
      const cur = confined
        ? (chat.workspaceDir || join(this.users.usersRoot, userRec.folder)).split(/[\\/]/).pop()
        : (chat.cwd || '未设定 (使用默认)');
      await reply(`当前默认工作目录: ${cur}${confined ? `（人格「${persona.label}」已锁定在专用文件夹内）` : ''}`).catch(() => {});
      return;
    }

    if (confined) {
      await reply(`当前人格「${persona.label}」的文件权限被限制在专用文件夹里，改不了工作目录。`).catch(() => {});
      return;
    }

    if (pathArg === 'reset') {
      chat.cwd = null;
      this.chats.set(chatKey, chat);
      this.saveStateThrottled();
      await reply('已重置默认工作目录。后续 /new 将使用系统默认路径。').catch(() => {});
      return;
    }

    const absolutePath = resolve(pathArg);
    chat.cwd = absolutePath;
    this.chats.set(chatKey, chat);
    this.saveStateThrottled();

    await reply(`📁 已设置该聊天的默认工作目录为: ${absolutePath}`).catch(() => {});
  }

  /**
   * 回合完成后的节流判定：是否需要后台记忆整理。
   * 触发条件（满足其一且距上次整理 > 10 分钟）：
   *   - 每累计 8 个回合（关键对话周期性沉淀）
   *   - PROFILE.md 超过 6KB（档案膨胀需要重组）
   */
  async maybeConsolidate(task) {
    try {
      const rec = this.users?.get(task.chatKey);
      if (!rec) return;
      rec._turnCount = (rec._turnCount || 0) + 1;
      // 会话轮换排程：累计回合达阈值 → 置 _rotatePending，等待下一次记忆
      // 沉淀完成后再轮换（consolidateUserMemory 完成回调执行），保证换会话
      // 前最后几轮的要点已写入 PROFILE/soul
      const rotateTurns = Number(this.config.users?.sessionRotateTurns || 0);
      if (rotateTurns > 0 && rec._turnCount >= rotateTurns && !rec._rotatePending) {
        rec._rotatePending = true;
        this.log.info(`会话轮换已排程 [${task.chatKey}]（${rec._turnCount} 回合达到阈值 ${rotateTurns}，记忆沉淀后执行）`);
      }
      let profileSize = 0;
      try { profileSize = (await stat(this.users.profilePath(rec))).size; } catch { /* 未建档忽略 */ }
      const due = rec._turnCount % 8 === 0 || profileSize > 6144 || Boolean(rec._rotatePending);
      if (!due) return;
      if (Date.now() - (rec.lastConsolidatedAt || 0) < 10 * 60_000) return;
      this.consolidateUserMemory(task.chatKey, rec._rotatePending
        ? '会话轮换前的记忆沉淀'
        : (profileSize > 6144 ? '档案超过 6KB，需要重组瘦身' : '周期性记忆沉淀（每 8 回合）'));
    } catch (e) {
      this.log.warn(`记忆整理判定异常 [${task.chatKey}]: ${e.message}`);
    }
  }

  /**
   * 后台记忆整理子代理：在用户专用文件夹内重组长期记忆（PROFILE.md 认知档案 /
   * soul 情感与关系记忆 / moments 重要时刻归档），不进任务列表、不发通知、
   * 不打扰用户对话。触发：人格切换 / 周期沉淀 / 档案超重 / 面板手动。
   * 单用户同时只跑一个；沙箱锁定 workspace-write（后台进程给最小权限）。
   * @returns {boolean} 是否成功启动
   */
  consolidateUserMemory(chatKey, reason = '手动触发') {
    try {
      const rec = this.users?.get(chatKey);
      if (!rec) return false;
      if (this._consolidations.has(chatKey)) return false; // 单用户串行
      const entry = { status: 'running', reason, startedAt: Date.now() };
      this._consolidations.set(chatKey, entry);
      const persona = PERSONAS[rec.persona] || PERSONAS[DEFAULT_PERSONA];
      const dir = join(this.users.usersRoot, rec.folder);

      // fire-and-forget：启动即返回，完成状态留在 _consolidations 供面板查看
      (async () => {
        let handle = null;
        try {
          // 记忆整理子代理模型：consolidationModel（面板可配，整理是机械活，
          // 可指向更便宜的模型）未配置时跟随机器人默认模型 config.model > 系统默认；
          // 不继承用户专属模型 (rec.model) 与全局用户模型 (config.users.defaultModel)
          const cm = this.config.consolidationModel;
          const ctx0 = await this.buildAgentContext((cm?.provider && cm?.model) ? { modelOverride: cm } : undefined);
          if (!ctx0) throw new Error('DSH 核心服务 ctx.agents 未准备好');
          const { agents, agentOptions, presetId, composeSetup } = ctx0;

          await this.users.seedWorkspace(dir, rec); // soul/ 等要素就位

          const consolidationSid = randomUUID();
          const created = await agents.create({
            sessionId: consolidationSid,
            ...(agentOptions ? { agentOptions } : {}),
            meta: {
              cwd: dir,
              ...(presetId !== undefined ? { agentPreset: presetId } : {}),
            },
            setup: composeSetup,
          });
          handle = created;
          applySessionPolicy(handle?.agent?.session, { sandbox: 'workspace-write', approval: 'never' });

          const prompt = '（记忆整理子代理。你是用户「' + (rec.displayName || rec.userName || rec.account) + '」的人格记忆管理员，当前人格：' + persona.label + '。'
            + '任务：读取本工作区的全部记忆文件（PROFILE.md、soul/soul.md、soul/moments.md、data/logbook.md 与 data/、skills/ 的 README），然后做一次整理迭代：\n'
            + '1) 合并重复信息，按主题重组 PROFILE.md（偏好与习惯 / 重要信息 / 对话风格反馈 / 关系进展），修正过时内容；\n'
            + '2) 把情感基调、关系里程碑、相处备忘整理进 soul/soul.md（时间线 + 当前状态 + 备忘）；\n'
            + '3) 本次整理的触发原因：' + reason + ' —— 若与最近对话有关，把要点补进对应文件；\n'
            + '4) 控制体积：PROFILE.md 与 soul.md 各保持在 4KB 以内，溢出的历史细节以「YYYY-MM-DD 一行要点」格式归档追加到 soul/moments.md；\n'
            + '5) 归档治理（长期防膨胀）：soul/moments.md 超过 120 行时，把最旧的条目蒸馏为 soul/soul.md「历史里程碑」区的一行总结后删除原条目，保持 moments.md ≤120 行（近期时刻原样保留）；\n'
            + '6) 关注事项治理（data/focus.md，没有就按文件头模板创建）：从本次整理范围的对话提炼/更新用户近期特别关注的事（考试/求职/项目/健康/家人等）—— 新关注登记、有进展的更新进展与日期、按活跃度调热度（hot≤3 天 / warm 本月 / cold 更久）、超过 30 天未动的条目蒸馏一行进 data/logbook.md 对应日期段后删除；\n'
            + '约束：不要与任何用户对话；不要改动 data/ 内结构化数据的既有内容（可新增）；data/logbook.md 只读参考、绝不改写（对话日志由封卷追加）；整理完成后输出一行改动摘要。）';
          handle.agent.followup(makeUserMessage(prompt));

          // 超时保护（3 分钟）：到点取消，whenIdle 自然返回
          const guard = setTimeout(() => {
            try { handle?.agent?.cancel?.('consolidation-timeout'); } catch { /* ignore */ }
          }, 180_000);
          if (typeof guard.unref === 'function') guard.unref();
          await this.awaitIdleSafe(handle.agent, consolidationSid);
          clearTimeout(guard);

          entry.status = 'done';
          entry.finishedAt = Date.now();
          rec.lastConsolidatedAt = Date.now();
          this.users.persistThrottled();
          this.log.info(`记忆整理完成 [${chatKey}]（${reason}）`);

          // 会话轮换：记忆已沉淀 → 粘性会话静默换新。防成年累月单会话事件
          // 日志无限增长（DSH 压缩只管活跃上下文，磁盘日志与 resume 载入成本
          // 随年限线性涨）。上下文连续性由 PROFILE/soul MD 层承载，下轮对话
          // 重新注入档案摘要（chat.reanchor）。任务正在运行则保留 pending，
          // 待下一轮结束重试。
          if (rec._rotatePending) {
            const chat = this.chats.get(chatKey);
            const activeTask = chat?.activeTaskId ? this.tasks.get(chat.activeTaskId) : null;
            if (!activeTask || !activeTask.agent || activeTask.status === 'running') {
              this.log.info(`会话轮换推迟 [${chatKey}]（无活跃 agent 或任务运行中），下轮结束后重试`);
            } else {
              // 封卷摘要：旧会话的原文上下文即将随轮换封存 —— 先让它把这一程
              // 的对话按日期写成日志（data/logbook.md，只追加），这是"三年后
              // 我们那天聊了什么"的回忆入口。失败不阻塞轮换（PROFILE/soul 已沉淀）
              try {
                const digestPrompt = '（封卷任务：这是你会话的最后一步。把本次会话期间与用户的全部对话按日期整理成简洁日志，用文件工具追加写入 data/logbook.md —— 格式：每个对话日一个「## YYYY-MM-DD」小节，小节内每个主题一行「- 主题：要点（关键决定/情绪/约定/游戏进度）」。只记录本会话内真实发生过的对话；不改写文件内既有条目；完成后只输出一行「已记录」。）';
                activeTask.agent.followup(makeUserMessage(digestPrompt));
                const digestGuard = setTimeout(() => {
                  try { activeTask.agent?.cancel?.('seal-digest-timeout'); } catch { /* ignore */ }
                }, 120_000);
                if (typeof digestGuard.unref === 'function') digestGuard.unref();
                await this.awaitIdleSafe(activeTask.agent, activeTask.sessionId);
                clearTimeout(digestGuard);
                this.log.info(`封卷摘要完成 [${chatKey}]（对话日志已追加 data/logbook.md）`);
              } catch (e) {
                this.log.warn(`封卷摘要失败 [${chatKey}]: ${e.message}（继续轮换，日志缺失不影响记忆层）`);
              }
              try {
                const rebuilt = await this.rebuildSession(activeTask, { ignoreConfigModel: false });
                if (rebuilt) {
                  rec._rotatePending = false;
                  rec._turnCount = 0; // 计数清零，下一轮换周期重新累计
                  chat.reanchor = true; // 下一条消息注入档案摘要
                  this.users.persistThrottled();
                  this.log.info(`会话轮换完成 [${chatKey}]：新会话 ${activeTask.sessionId}（旧日志封存磁盘）`);
                  this._diag?.(`[rotate] task=${activeTask.id} 会话已轮换 -> ${activeTask.sessionId}`);
                } else {
                  this.log.warn(`会话轮换失败 [${chatKey}]（重建未成功），保留 pending 下轮重试`);
                }
              } catch (e) {
                this.log.warn(`会话轮换异常 [${chatKey}]: ${e.message}（保留 pending 下轮重试）`);
              }
            }
          }
        } catch (e) {
          entry.status = 'error';
          entry.error = String(e?.message || e);
          entry.finishedAt = Date.now();
          this.log.warn(`记忆整理失败 [${chatKey}]: ${entry.error}`);
        } finally {
          try { await handle?.dispose?.(); } catch { /* ignore */ }
          // 状态保留 3 分钟供面板查看，随后清除
          const cleanup = setTimeout(() => this._consolidations.delete(chatKey), 180_000);
          if (typeof cleanup.unref === 'function') cleanup.unref();
        }
      })();
      this.log.info(`记忆整理子代理已启动 [${chatKey}]（${reason}）`);
      return true;
    } catch (e) {
      this.log.warn(`记忆整理启动失败 [${chatKey}]: ${e.message}`);
      this._consolidations.delete(chatKey);
      return false;
    }
  }

  /**
   * 处理 session/event 监听回调 (使用 tasksBySession 快速 Map 查找)
   */
  handleSessionEvent(session, event) {
    if (!session || !event) return;

    // 直接在 Map 索引中高效匹配 task
    const task = this.tasksBySession.get(session.id);
    if (!task) return;

    if (this.isModelActivityEvent(event)) {
      task._turnModelActivity = true;
    }

    if (event.type === 'tool/call' && event.data) {
      const name = event.data.name || '';
      const args = event.data.arguments || {};
      const argsSummary = typeof args === 'object' ? JSON.stringify(args).slice(0, 40) : String(args).slice(0, 40);

      task.currentTool = `${name}(${argsSummary})`;
      task.toolCalls = (task.toolCalls || 0) + 1;

      // 解析 todo_write
      if (name === 'todo_write' && args.todos && Array.isArray(args.todos)) {
        const total = args.todos.length;
        const doneCount = args.todos.filter((td) => td.status === 'completed' || td.completed).length;
        task.todoSummary = `⏳${total - doneCount} ✅${doneCount}`;

        // 里程碑汇报：todo 从「有未完成」翻转为「全部完成」，且本轮已运行
        // 超过 1 分钟（短任务不打扰）→ 主动发一条阶段完成消息（联络官式）
        const prevPending = task._todoPending;
        const pending = total - doneCount;
        task._todoPending = pending;
        if (prevPending !== undefined && prevPending > 0 && pending === 0
          && task.status === 'running' && Date.now() - (task.turnStartedAt || 0) > 60000) {
          const mInst = this.adapters.get(task.adapter);
          if (mInst && typeof mInst.sendText === 'function') {
            const mTarget = task.chatTarget || { type: 'private', id: task.chatId };
            mInst.sendText(mTarget, `这批 ${total} 件小事都搞定了，我接着往下推。`).catch(() => {});
          }
        }
      }
    } else if (event.type === 'assistant/message' && event.data?.message?.content) {
      const content = event.data.message.content;
      let text = '';
      if (Array.isArray(content)) {
        text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      } else if (typeof content === 'string') {
        text = content;
      }
      task.lastAssistantText = text;
      // 非回合期的自主输出 → 推给用户：子代理完成通知触发主会话转述（工作模式
      // 默认派子代理后，结果的送达路径），以及未来的主动消息。回合进行中的
      // assistant/message 由 runTurn 收尾统一交付，此处跳过（status 防串）。
      if (task.status !== 'running' && text) {
        this.deliverOffTurnOutput(task, text).catch((e) => {
          this.log.warn(`非回合输出推送失败 [${task.chatKey}]: ${e.message}`);
        });
      }
    }
  }

  /**
   * 非回合自主输出推送（用户没发消息、网关也没跑回合，agent 自己产出的回复文本）。
   * 场景：联络官派子代理干活 → 先回一句就结束本轮 → 子代理完成通知唤醒主会话 →
   * 模型转述结果 —— 这段转述用户看不到（runTurn 已收尾），网关在此代为送达。
   * 守则见 AGENTS.md 工作模式：转述末尾可标 [发文件:名] 交付子代理产出物。
   */
  async deliverOffTurnOutput(task, rawText) {
    // 剥 DSML 控制标签（与回合内同规则）
    let text = String(rawText || '')
      .replace(/<｜｜DSML｜｜[^>]*>[^<]*<\/｜｜DSML｜｜[^>]*>/g, '')
      .replace(/<\/?｜｜DSML｜｜[^>]*>/g, '')
      .trim();
    if (!text) return;
    // 只推当前活跃任务（粘性会话的现任；历史任务/已切走的会话不推）
    const chat = this.chats.get(task.chatKey);
    if (!chat || chat.activeTaskId !== task.id) return;
    // 回合刚交付过相同文本 → 防重（事件与状态翻转的竞态兜底）
    if (text === (task._lastDeliveredText || '')) return;
    const adapterInst = this.adapters.get(task.adapter);
    if (!adapterInst || typeof adapterInst.sendText !== 'function') return;
    const target = task.chatTarget || { type: 'private', id: task.chatId };
    // 文件标注交付：[发文件:名] → 从待发盘匹配发送（子代理产出物随转述送达）
    const marks = this.parseFileMarkers(text);
    text = marks.text.trim();
    let markedFiles = [];
    if (marks.names.length > 0) {
      try {
        const tray = await this.extractTurnFiles(task);
        markedFiles = this.matchMarkedFiles(marks.names, tray.sendable);
      } catch { /* 盘读失败不阻塞文字 */ }
    }
    const strip = task.adapter !== 'onebot11';
    const outText = strip ? stripFaceMarkers(text) : text;
    if (outText) {
      const replyFn = async (t) => {
        const s = strip ? stripFaceMarkers(String(t)) : String(t);
        return await adapterInst.sendText(target, s); // 返回值透传：发送失败要能被上层看见
      };
      const delivered = await this.sendReplyBurst(replyFn, outText);
      if (delivered) {
        task._lastDeliveredText = text;
        this.markOutbound(task);
        this._diag?.(`[offturn] task=${task.id} pushed: ${JSON.stringify(text.slice(0, 120))}`);
      } else {
        // 不写锚记：通道抖动/限流导致没送达时，保留后续重发机会
        this.log.warn(`[offturn] task=${task.id} 文字推送未送达，已跳过交付锚记以便重试`);
      }
    }
    // 标注的文件随后送出（先文后物，与回合内节奏一致）
    for (const f of markedFiles) {
      try {
        const res = adapterInst.sendFile
          ? await adapterInst.sendFile(target, f.path, { name: f.filename })
          : { ok: false };
        if (res && res.ok !== false) {
          this.markFileSent(task, f);
          this._diag?.(`[offturn] file sent: ${f.path}`);
        }
      } catch (e) {
        this._diag?.(`[offturn] file send fail: ${f.path} ${e.message}`);
      }
    }
  }

  /**
   * 扫描并触发长时运行任务的定时进度通知 (带防刷屏机制与正确 chatTarget)
   */
  checkProgressNotifications() {
    const interval = this.config.progressIntervalMs || 180000;
    const now = Date.now();

    for (const task of this.tasks.values()) {
      if (task.status === 'running' && task.turnStartedAt > 0) {
        // 降噪闸门：自上次对用户说话（慢提示/steer确认/正文/上一条进度）起
        // interval 内不再推进度 —— 刚说过话又追「已经跑了 N 分钟」像两个人在打架
        const lastTouch = Math.max(task.lastProgressAt || 0, task.lastOutboundAt || 0, task.turnStartedAt || 0);
        if (now - lastTouch >= interval) {
          task.lastProgressAt = now; // 仅触发一次，防止 30s 扫描防刷屏

          const minutes = Math.max(1, Math.floor((now - task.turnStartedAt) / 60000));
          const adapterInst = this.adapters.get(task.adapter);
          if (adapterInst) {
            const target = task.chatTarget || { type: 'private', id: task.chatId };
            // 联络官式人话汇报：不暴露工具名/调用次数等内部遥测（保密层）
            const msg = this.composeProgressText(task, minutes);
            adapterInst.sendText(target, msg).catch(() => {});
            this.markOutbound(task);
          }
        }
      }
    }
  }

  /**
   * 聊天式拆条发送：正文无代码块且含空行分段时，按段依次发送（模拟真人连发
   * 短消息）。依据口语化研究 R1 —— 拆条是 IM 语域的默认形态（LCCC：中文对话
   * 每轮平均 10-13 字；Baron：utterance breaks 是 IM 常态），网关层实现比
   * prompt 层要求"写短"更可靠。
   * 不拆的情形：含代码围栏（交付物）；单段；超 6 段（长汇报整条发）。
   */
  /**
   * 分片发送回复正文。
   *
   * 返回「是否送达」：适配器若显式返回 `{ ok: false }` 即视为失败。
   * 未返回任何值（多数适配器的历史契约）按成功处理，保持向后兼容。
   * 调用方据此决定是否写交付锚记——失败却写了锚记会导致该内容**永不重发**。
   * @returns {Promise<boolean>} 至少一段送达 / 无需投递时返回 true
   */
  async sendReplyBurst(reply, text) {
    const t = String(text || '');
    if (!t) return true;
    const sendOne = async (s) => {
      try {
        const r = await reply(s);
        return !(r && r.ok === false);
      } catch {
        return false;
      }
    };
    const segments = /```/.test(t)
      ? null
      : t.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
    if (!segments || segments.length <= 1 || segments.length > 6) {
      return await sendOne(t);
    }
    let anyOk = false;
    for (let i = 0; i < segments.length; i++) {
      if (await sendOne(segments[i])) anyOk = true;
      if (i < segments.length - 1) {
        await new Promise((r) => {
          const tm = setTimeout(r, 600);
          if (typeof tm.unref === 'function') tm.unref();
        });
      }
    }
    return anyOk;
  }

  /**
   * 内部 todo 摘要（⏳N ✅M）→ 人话（M/总）
   */
  todoHuman(summary) {
    const m = /⏳(\d+)\s*✅(\d+)/.exec(String(summary || ''));
    if (!m) return String(summary || '');
    const pending = Number(m[1]);
    const done = Number(m[2]);
    return `${done}/${done + pending}`;
  }

  /**
   * 组装人话进度消息（联络官式汇报）：
   * 优先 todo 进度（⏳N ✅M → "已完成 M 项、还剩 N 项"），其次最近一条
   * 助手输出的尾部摘要（脱宿主路径、截断）；绝不包含工具名、调用次数、
   * 内部路径等技术遥测。全部缺失时退化为"正在推进"。
   */
  composeProgressText(task, minutes) {
    let todoPart = '';
    if (task.todoSummary) {
      const m = /⏳(\d+)\s*✅(\d+)/.exec(task.todoSummary);
      if (m) {
        const pending = Number(m[1]);
        const done = Number(m[2]);
        todoPart = pending > 0 ? `已完成 ${done} 项、还剩 ${pending} 项` : `${done} 项小任务全部完成`;
      }
    }
    let tail = '';
    try {
      const lines = String(task.lastAssistantText || '').split('\n').map((s) => s.trim()).filter(Boolean);
      tail = lines.length ? lines[lines.length - 1] : '';
      tail = this.sanitizeHostPaths(tail, task.workspaceDir);
      if (tail.length > 80) tail = `${tail.slice(0, 80)}…`;
    } catch { /* 摘要失败不影响兜底文案 */ }
    const head = todoPart || '还在弄';
    return `${head}${tail ? `，最近：${tail}` : ''}，跑了 ${minutes} 分钟了，弄好就回你`;
  }

  /**
   * 获取所有注册 Adapter 的实时状态列表
   */
  getAdapterStatuses() {
    return Array.from(this.adapters.values()).map((a) => ({
      kind: a.kind,
      ...a.status(),
    }));
  }

  /**
   * 获取最近 Task 列表 (用于 WebUI)
   */
  getRecentTasks(limit = 20) {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map(({ agent, dispose, chain, ...safeTask }) => safeTask);
  }

  /**
   * 获取脱敏后的配置信息。
   *
   * 递归处理任意深度：旧实现只遮 adapter 顶层的 4 个字段，漏掉了嵌套的
   * `adapters.onebot11.napcatWebui.token`（该 token 由 napcat-process.js 写回 settings，
   * 是真实凭据）等深层密钥，与其「脱敏」语义不符。
   * 键名命中 SECRET_KEY_RE 即遮蔽，新增平台/字段无需再改这里。
   */
  getSanitizedConfig() {
    const SECRET_KEY_RE = /(token|secret|password|passwd|api[_-]?key|access[_-]?key|credential)/i;
    const MASK = '***';
    const walk = (node, depth = 0) => {
      if (depth > 8 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }
      for (const key of Object.keys(node)) {
        const val = node[key];
        if (val && typeof val === 'object') {
          walk(val, depth + 1);
        } else if (typeof val === 'string' && val !== '' && SECRET_KEY_RE.test(key)) {
          node[key] = MASK;
        }
      }
    };
    const clone = JSON.parse(JSON.stringify(this.config));
    walk(clone);
    return clone;
  }

  /**
   * Gateway 完整资源清理
   */
  async dispose() {
    this.log.info('开始清理 Gateway 资源...');

    if (this.screenWatch) {
      try { this.screenWatch.stop(); } catch { /* ignore */ }
      this.screenWatch = null;
    }

    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }

    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    if (typeof this.unsubEvents === 'function') {
      this.unsubEvents();
      this.unsubEvents = null;
    }

    // 运行中的回合即将被卸载打断（部署 remount/进程退出）→ 保存原始用户消息，
    // 新实例启动 15s 后 replayPendingMessages 补跑 —— 消息不再因部署时机丢失
    try {
      const pending = [];
      for (const task of this.tasks.values()) {
        if (task.status === 'running' && task._replayText) {
          pending.push({
            chatKey: task.chatKey, adapter: task.adapter,
            text: task._replayText, at: Date.now(),
          });
        }
      }
      if (pending.length > 0) {
        const p = this.getPaths().statePath.replace(/state\.json$/, 'pending-replay.json');
        let existing = [];
        try { existing = JSON.parse(await readFile(p, 'utf8')); } catch { /* 首次无文件 */ }
        const merged = (Array.isArray(existing) ? existing : []).concat(pending).slice(-20);
        await writeFile(p, JSON.stringify(merged, null, 2), 'utf8');
        this.log.warn(`卸载打断 ${pending.length} 个运行中回合，消息已存待重放（新实例将补跑）`);
      }
    } catch (e) {
      this.log.warn(`保存待重放消息失败: ${e.message}`);
    }

    // 释放所有已挂载的 Agent 句柄。
    // 必须 await：dispose 可能返回 Promise，同步 try/catch 抓不住其 rejection，
    // 逃逸成 unhandledRejection 会按 Node 默认策略终止整个 DSH 后端；且不等它结束
    // 就重建适配器，新网关可能复用"正在被销毁"的同 sessionId 句柄 → 该用户会话变砖。
    for (const task of this.tasks.values()) {
      if (typeof task.dispose === 'function') {
        try {
          await task.dispose();
        } catch (e) {
          this.log.warn(`释放 Task [${task.id}] agent 句柄失败:`, e);
        }
      }
      task.agent = null;
      task.dispose = null;
    }

    this.tasksBySession.clear();

    // 保存最终状态
    await this.saveStateNow();
    this.log.info('Gateway 资源清理完成');
  }
}
