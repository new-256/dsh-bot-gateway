/**
 * @file lib/adapters/onebot11.js
 * @description OneBot v11 适配器（QQ 个人号），支持 forward-ws 客户端与 reverse-ws 服务器模式、
 *              自动学习 selfId、消息切块与发送、@ 触发解析。
 */

import { createLogger, createBackoffScheduler, splitText, createWsServer } from '../util.js';
import { parseFaceMarkers, faceIdToMarker } from '../faces.js';

/**
 * 工厂函数：创建 OneBot v11 适配器
 * @param {string} kind - 'onebot11'
 * @param {object} adapterConfig - onebot11 配置
 * @param {object} deps - { log, core, config }
 */
export function createAdapter(kind, adapterConfig, deps) {
  const log = deps.log || createLogger('onebot11');
  const core = deps.core;

  let state = 'starting'; // starting | connected | reconnecting | error | disabled
  let detail = '初始化中';
  let selfId = String(adapterConfig.selfId || '0');

  let wsClient = null; // forward-ws client
  let wsServerObj = null; // reverse-ws server
  let activeConn = null; // 当前活跃的 WS 连接 (forward 或 reverse)
  let scheduler = null;
  let isStopped = false;
  let lastInboundAt = 0; // 最近一次入站帧时间（看门狗判僵尸用）
  let inboundWatchdog = null;

  const echoCallbacks = new Map();

  function updateStatus(newState, newDetail) {
    state = newState;
    detail = newDetail;
    log.info(`状态变更为: ${state} (${detail})`);
  }

  function stopInboundWatchdog() {
    if (inboundWatchdog) {
      clearInterval(inboundWatchdog);
      inboundWatchdog = null;
    }
  }

  /**
   * 清洗与解析包含 CQ 码或数组形式的 OneBot 消息。
   * face 段（用户发的原生小黄脸）回显为 [表情:名称] 文本，模型能看见情绪。
   */
  function extractMessageText(rawMsg) {
    if (typeof rawMsg === 'string') {
      // 剥离 CQ 码 [CQ:at,qq=123] 等
      return rawMsg.replace(/\[CQ:[^\]]+\]/g, '').trim();
    }
    if (Array.isArray(rawMsg)) {
      let text = '';
      for (const seg of rawMsg) {
        if (seg.type === 'text') {
          text += seg.data?.text || '';
        } else if (seg.type === 'face' && seg.data?.id !== undefined) {
          text += faceIdToMarker(seg.data.id);
        }
      }
      return text.trim();
    }
    return '';
  }

  /**
   * 解析 CQ 码参数串（k=v,k2=v2）→ 对象，并做 CQ 转义还原
   */
  function parseCqParams(body) {
    const out = {};
    for (const kv of body.split(',')) {
      const eq = kv.indexOf('=');
      if (eq <= 0) continue;
      const k = kv.slice(0, eq).trim();
      const v = kv.slice(eq + 1)
        .replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
      out[k] = v;
    }
    return out;
  }

  /**
   * 提取消息里的多媒体段（图片/语音/视频/文件），统一成 MediaStore 的入参。
   * NapCat 通常直接给 url；缺 url 时用 get_image / get_file 动作按需解析
   * （resolve 惰性回调，只有真要入库才发请求）。
   */
  function extractMedia(rawMsg) {
    const KINDS = { image: 'image', record: 'record', video: 'video', file: 'file' };
    const items = [];

    const push = (type, d) => {
      const kind = KINDS[type];
      if (!kind) return;
      const fileId = d.file || d.file_id || '';
      const url = d.url || '';
      items.push({
        kind,
        name: d.file_name || d.filename || (typeof fileId === 'string' && /\.[a-z0-9]{1,8}$/i.test(fileId) ? fileId : ''),
        url,
        size: Number(d.file_size || 0) || undefined,
        // 惰性解析：QQ 侧 file/file_id → 可下载 URL
        resolve: url ? undefined : async () => {
          const action = kind === 'image' ? 'get_image' : 'get_file';
          const res = await sendJson(action, { file: fileId, file_id: fileId });
          return res?.data?.url || res?.data?.file || '';
        },
      });
    };

    if (Array.isArray(rawMsg)) {
      for (const seg of rawMsg) push(seg?.type, seg?.data || {});
    } else if (typeof rawMsg === 'string') {
      const re = /\[CQ:([a-z]+),([^\]]*)\]/gi;
      let m;
      while ((m = re.exec(rawMsg)) !== null) push(m[1].toLowerCase(), parseCqParams(m[2]));
    }
    return items;
  }

  /**
   * 检查群聊消息是否触发，并剥离 @/前缀 提取纯文本
   */
  function checkGroupTrigger(rawMsg, msgText) {
    const trigger = adapterConfig.groupTrigger || 'mention';
    const prefix = adapterConfig.groupPrefix || '/bot';

    if (trigger === 'prefix') {
      if (msgText.startsWith(prefix)) {
        return { triggered: true, text: msgText.slice(prefix.length).trim() };
      }
      return { triggered: false, text: '' };
    }

    // mention (@) 模式
    let isAtMe = false;
    if (Array.isArray(rawMsg)) {
      isAtMe = rawMsg.some((seg) => seg.type === 'at' && String(seg.data?.qq) === String(selfId));
    } else if (typeof rawMsg === 'string') {
      isAtMe = rawMsg.includes(`[CQ:at,qq=${selfId}]`) || rawMsg.includes(`@${selfId}`);
    }

    if (isAtMe) {
      return { triggered: true, text: msgText };
    }

    return { triggered: false, text: '' };
  }

  /**
   * 处理 OneBot 接收到的 JSON 事件包
   */
  function handleOneBotEvent(event, sendRaw) {
    if (!event || typeof event !== 'object') return;

    // 处理 API 回包 echo 匹配
    if (event.echo && echoCallbacks.has(event.echo)) {
      const entry = echoCallbacks.get(event.echo);
      echoCallbacks.delete(event.echo);
      if (entry?.timer) clearTimeout(entry.timer);
      if (typeof entry?.resolve === 'function') entry.resolve(event);
      else if (typeof entry === 'function') entry(event);
      return;
    }

    // 元事件：生命周期学习 selfId
    if (event.post_type === 'meta_event') {
      if (event.self_id) {
        selfId = String(event.self_id);
        log.info(`自动学习获得机器人 selfId: ${selfId}`);
      }
      return;
    }

    // 消息事件
    if (event.post_type === 'message') {
      const isGroup = event.message_type === 'group';
      const userId = String(event.user_id || '');
      const chatId = isGroup ? String(event.group_id || '') : userId;
      const userName = event.sender?.card || event.sender?.nickname || userId;

      if (event.self_id) {
        selfId = String(event.self_id);
      }

      const rawMsg = event.message;
      const fullText = extractMessageText(rawMsg);
      const media = extractMedia(rawMsg);

      let textToProcess = fullText;
      if (isGroup) {
        const check = checkGroupTrigger(rawMsg, fullText);
        if (!check.triggered) return; // 未触发 @ 或 前缀
        textToProcess = check.text;
      }

      // 纯媒体消息（只发图/文件不带字）也要放行：core 会补占位文本
      if (!textToProcess && media.length === 0) return;

      log.info(`收到消息 (${isGroup ? '群聊' : '私聊'} ${chatId} / 用户 ${userId}): ${textToProcess}${media.length ? ` [媒体 ${media.length} 项]` : ''}`);

      // 触发 core 核心路由
      // core.onMessage 是 async：必须显式 .catch 兜住 rejection，
      // 未处理的 rejection 会打挂整个 DSH 后端；外层套 Promise.resolve 以兼容
      // 同步返回 undefined 的 core 实现（否则直接 .catch 会抛 TypeError）。
      Promise.resolve(core.onMessage({
        adapter: kind,
        chatId,
        userId,
        userName,
        text: textToProcess,
        media,
        isGroup,
        reply: async (replyText) => {
          await sendText({ type: isGroup ? 'group' : 'private', id: chatId }, replyText);
        }
      })).catch((e) => log.error('onMessage 处理失败:', e));
    }
  }

  /**
   * 向 外部/客户端 发送原始 JSON 包
   */
  function sendJson(action, params, timeoutMs = 10000) {
    return new Promise((resolve) => {
      if (!activeConn) {
        log.warn('无法发送 WS 消息：连接未就绪');
        resolve({ status: 'failed', retcode: -1, message: 'WS not connected' });
        return;
      }

      const echo = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const payload = JSON.stringify({ action, params, echo });

      // 超时清理回调（文件上传等大负载可传更长超时；响应到达即清除计时器，
      // 防止长超时定时器拖住进程事件循环 —— 120s 泄漏曾让测试进程挂死）
      const timer = setTimeout(() => {
        if (echoCallbacks.has(echo)) {
          const entry = echoCallbacks.get(echo);
          echoCallbacks.delete(echo);
          if (typeof entry?.resolve === 'function') entry.resolve({ status: 'timeout', retcode: -1 });
        }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      echoCallbacks.set(echo, { resolve, timer });

      try {
        // activeConn 只有两种形态：forward-ws 的 { send, close } 与 reverse-ws 的
        // createWsServer 连接对象（同样带 send）。两者都必有 send，故只需这一个分支；
        // 原 else if (activeConn.socket) 分支不可达，且内部直接 socket.write 会绕过
        // RFC6455 帧封装，属错误写法，故删除。
        activeConn.send(payload);
      } catch (e) {
        log.error('发送 OneBot WS 消息失败:', e);
        const entry = echoCallbacks.get(echo);
        echoCallbacks.delete(echo);
        if (entry?.timer) clearTimeout(entry.timer);
        resolve({ status: 'error', retcode: -1, error: String(e) });
      }
    });
  }

  /**
   * 启动 forward-ws 模式 (全局 WebSocket 宥接字客户端)。
   * 连接前先经 deps.resolveEndpoint 解析实际端点（wsl 模式下把 127.0.0.1 改写为
   * WSL 虚拟机 IP，绕过不可靠的 localhost 转发中继）。
   */
  async function startForwardWs() {
    if (isStopped) return;

    let baseUrl = adapterConfig.url || 'ws://127.0.0.1:3001';
    if (typeof deps.resolveEndpoint === 'function') {
      try {
        const resolved = await deps.resolveEndpoint(baseUrl);
        if (resolved) baseUrl = resolved;
      } catch {}
    }

    let url = baseUrl;
    if (adapterConfig.accessToken) {
      const sep = url.includes('?') ? '&' : '?';
      url += `${sep}access_token=${encodeURIComponent(adapterConfig.accessToken)}`;
    }

    updateStatus('starting', `连接中 ${url}`);

    try {
      wsClient = new WebSocket(url);

      wsClient.onopen = () => {
        if (isStopped) {
          wsClient.close();
          return;
        }
        updateStatus('connected', `已连接到 NapCat/OneBot (${url})`);
        scheduler.reset();
        lastInboundAt = Date.now();

        activeConn = {
          send: (msg) => wsClient.send(msg),
          close: () => wsClient.close(),
        };

        // 入站看门狗：NapCat 心跳间隔 30s，90s 无任何入站帧 = 僵尸连接
        // （TCP 半死：状态仍 connected 但事件断流，2026-09-05 事故中机器人
        // 因此静默无响应 3.5 小时）。判定后强制断开走正常重连流程。
        stopInboundWatchdog();
        inboundWatchdog = setInterval(() => {
          if (isStopped || !wsClient) return;
          const silentMs = Date.now() - lastInboundAt;
          if (silentMs > 90000) {
            log.warn(`WS 入站看门狗：${Math.round(silentMs / 1000)}s 无入站帧，判定僵尸连接，强制重连`);
            stopInboundWatchdog();
            try { wsClient.close(); } catch { /* ignore */ }
            activeConn = null;
            if (!isStopped) {
              updateStatus('reconnecting', '看门狗判定连接僵死，强制重连...');
              scheduler.schedule();
            }
          }
        }, 30000);
        if (typeof inboundWatchdog.unref === 'function') inboundWatchdog.unref();

        // 发送 get_login_info 自动学习 selfId
        sendJson('get_login_info', {}).then((res) => {
          if (res?.data?.user_id) {
            selfId = String(res.data.user_id);
            log.info(`API 获取 selfId: ${selfId}`);
          }
        });
      };

      wsClient.onmessage = (evt) => {
        lastInboundAt = Date.now();
        try {
          const event = JSON.parse(evt.data);
          handleOneBotEvent(event);
        } catch (e) {
          log.error('解析 OneBot 事件 JSON 失败:', e);
        }
      };

      wsClient.onclose = (evt) => {
        stopInboundWatchdog();
        activeConn = null;
        if (!isStopped) {
          updateStatus('reconnecting', `连接断开 (code: ${evt.code})，准备重连...`);
          scheduler.schedule();
        }
      };

      wsClient.onerror = (err) => {
        log.error('WebSocket 客户端报错:', err);
      };

    } catch (err) {
      log.error('创建 WebSocket 客户端抛错:', err);
      updateStatus('error', err.message || '连接错误');
      scheduler.schedule();
    }
  }

  /**
   * 启动 reverse-ws 模式 (服务器模式)
   */
  function startReverseWs() {
    const port = adapterConfig.listenPort || 3002;
    const host = adapterConfig.listenHost || '127.0.0.1';

    updateStatus('starting', `监听端口 ${host}:${port}`);

    wsServerObj = createWsServer({
      port,
      host,
      onConnection(conn) {
        // 校验 access_token (如果有配置)
        if (adapterConfig.accessToken) {
          const reqUrl = conn.req.url || '';
          const tokenMatch = reqUrl.match(/access_token=([^&]+)/);
          const token = tokenMatch ? decodeURIComponent(tokenMatch[1]) : '';
          if (token !== adapterConfig.accessToken) {
            log.warn('反向 WS 鉴权失败，拒绝连接');
            conn.close(4001, 'Unauthorized token');
            return;
          }
        }

        log.info('反向 WS 收到客户端连接');
        activeConn = conn;
        updateStatus('connected', `客户端已连接至反向 WS (端口 ${port})`);
      },
      onMessage(conn, data) {
        try {
          const event = JSON.parse(data);
          handleOneBotEvent(event);
        } catch (e) {
          log.error('反向 WS 解析事件失败:', e);
        }
      },
      onClose(conn) {
        if (activeConn === conn) {
          activeConn = null;
          updateStatus('starting', `反向 WS 等待客户端连接 (端口 ${port})`);
        }
      },
      onError(err) {
        log.error('反向 WS 服务器报错:', err);
        updateStatus('error', err.message || 'WS 服务器错误');
      }
    });
  }

  /**
   * 发送文本消息（自动切块）。文本中的 [表情:名称] 标记渲染成 QQ 原生小黄脸
   * face 段，与文字内联在同一条消息里（和人打字带表情一样）；未识别的名称
   * 保持字面量。长文本切块时保持 段落顺序，face 跟随其前后的文字分组。
   */
  async function sendText(target, text, opts = {}) {
    if (!text) return { ok: true };

    const maxChars = Math.min(1800, deps.config?.replyChunkChars || 1800);
    const targetType = typeof target === 'string' ? 'private' : (target.type || 'private');
    const targetId = typeof target === 'string' ? target : String(target.id || '');

    // 1. 解析表情标记 → 段落流
    const { segments } = parseFaceMarkers(text);

    // 2. 段落打包成消息组（每组累计文字 ≤ maxChars，face 不占长度保持内联）
    const messages = [];
    let cur = [];
    let curLen = 0;
    for (const seg of segments) {
      if (seg.type === 'face') {
        cur.push({ type: 'face', data: { id: seg.id } });
        continue;
      }
      const chunks = splitText(seg.text, maxChars);
      for (const chunk of chunks) {
        if (!chunk) continue;
        if (curLen + chunk.length > maxChars && cur.length > 0) {
          messages.push(cur);
          cur = [];
          curLen = 0;
        }
        cur.push({ type: 'text', data: { text: chunk } });
        curLen += chunk.length;
      }
    }
    if (cur.length > 0) messages.push(cur);
    if (messages.length === 0) return { ok: true };

    // 3. 逐组发送（face 段被协议端明确拒发 → 剥掉 face 重发纯文本，内容必须到达；
    //    timeout 不重试 —— 可能实际已送达，重发会重复，故只记日志不改判定）
    let ok = true;
    let lastErr = '';
    for (const msgSegments of messages) {
      const action = targetType === 'group' ? 'send_group_msg' : 'send_private_msg';
      const mkParams = (segs) => (targetType === 'group'
        ? { group_id: targetId, message: segs }
        : { user_id: targetId, message: segs });

      const r = await sendJson(action, mkParams(msgSegments));
      const bad = Boolean(r) && (r.status === 'failed' || r.status === 'error');
      if (bad && msgSegments.some((s) => s.type === 'face')) {
        const textOnly = msgSegments.filter((s) => s.type === 'text');
        if (textOnly.length > 0) {
          log.warn(`face 段发送被拒（${r.message || r.status}），剥掉表情重发纯文本`);
          const r2 = await sendJson(action, mkParams(textOnly));
          if (r2 && (r2.status === 'failed' || r2.status === 'error')) {
            ok = false;
            lastErr = r2.message || r2.status;
          }
          continue;
        }
      }
      if (bad) {
        ok = false;
        lastErr = r.message || r.status;
        log.error(`OneBot 发送失败 (${action}): status=${r.status} ${r.message || ''}`);
      } else if (!r) {
        // sendJson 在未配置/无活动连接时返回 null —— 属真实失败，不能静默
        ok = false;
        lastErr = '未连接或无响应';
        log.error(`OneBot 发送失败 (${action}): 无活动连接`);
      } else if (r.status === 'timeout') {
        // 结果未知：可能已送达，重发会重复。记日志但不算失败（保持既有策略）
        log.warn(`OneBot 发送超时 (${action})，结果未知（按已送达处理，不重发）`);
      }
    }
    return { ok, error: lastErr };
  }

  /**
   * 发送文件（文档/表格/压缩包等附件）。OneBot v11 文件上传走独立 action：
   * 私聊 upload_private_file / 群聊 upload_group_file，file 参数传 base64://
   * （NapCat 统一 URI 解析器支持，2026-09-05 实测 retcode=0；且 NapCat 在
   * WSL 容器内读不到宿主路径，base64 是唯一可靠通道）。
   * 注意实测单帧上限：20MB 稳定（11.9s），50MB 被静默丢弃 —— 网关层已按
   * 20MB 拦截（core.extractTurnFiles），超过不会走到这里。大文件上传超时 120s。
   */
  async function sendFile(target, filePath, opts = {}) {
    if (!filePath) return { ok: false, error: 'Empty filePath' };

    const targetType = typeof target === 'string' ? 'private' : (target.type || 'private');
    const targetId = typeof target === 'string' ? target : String(target.id || '');

    try {
      const { readFile } = await import('node:fs/promises');
      const { basename: bname } = await import('node:path');
      const buf = await readFile(filePath);
      const name = opts.name || bname(filePath);
      const filePayload = `base64://${buf.toString('base64')}`;

      const action = targetType === 'group' ? 'upload_group_file' : 'upload_private_file';
      const params = targetType === 'group'
        ? { group_id: targetId, file: filePayload, name }
        : { user_id: targetId, file: filePayload, name };

      const res = await sendJson(action, params, 120000);
      if (res?.status === 'ok' || res?.retcode === 0) {
        log.info(`文件发送成功 (${targetType} ${targetId}): ${name}`);
        return { ok: true, data: res?.data };
      }
      const errMsg = res?.message || res?.wording || res?.error || `retcode ${res?.retcode}`;
      log.warn(`文件发送失败 (${targetType} ${targetId}): ${errMsg}`);
      return { ok: false, error: errMsg };
    } catch (e) {
      log.error(`发送文件抛错 (${targetType} ${targetId}):`, e);
      return { ok: false, error: e.message };
    }
  }

  /**
   * 发送图片消息（支持本地文件路径、Buffer、base64://、http:// 链接）
   */
  async function sendImage(target, imageSource, opts = {}) {
    if (!imageSource) return { ok: false, error: 'Empty imageSource' };

    const targetType = typeof target === 'string' ? 'private' : (target.type || 'private');
    const targetId = typeof target === 'string' ? target : String(target.id || '');

    let filePayload = '';
    try {
      if (typeof imageSource === 'string') {
        if (imageSource.startsWith('base64://') || imageSource.startsWith('http://') || imageSource.startsWith('https://') || imageSource.startsWith('file://')) {
          filePayload = imageSource;
        } else {
          // 本地文件路径：读取为 base64:// 格式（跨 Docker / WSL / 本地 Windows 容器环境均 100% 兼容无路径映射问题）
          const { readFile } = await import('node:fs/promises');
          const buf = await readFile(imageSource);
          filePayload = `base64://${buf.toString('base64')}`;
        }
      } else if (Buffer.isBuffer(imageSource) || imageSource instanceof Uint8Array) {
        filePayload = `base64://${Buffer.from(imageSource).toString('base64')}`;
      } else if (imageSource && typeof imageSource === 'object') {
        if (imageSource.base64) {
          filePayload = imageSource.base64.startsWith('base64://') ? imageSource.base64 : `base64://${imageSource.base64}`;
        } else if (imageSource.url) {
          filePayload = imageSource.url;
        } else if (imageSource.path) {
          const { readFile } = await import('node:fs/promises');
          const buf = await readFile(imageSource.path);
          filePayload = `base64://${buf.toString('base64')}`;
        }
      }

      if (!filePayload) {
        return { ok: false, error: 'Invalid image payload' };
      }

      const action = targetType === 'group' ? 'send_group_msg' : 'send_private_msg';
      const params = targetType === 'group'
        ? { group_id: targetId, message: [{ type: 'image', data: { file: filePayload } }] }
        : { user_id: targetId, message: [{ type: 'image', data: { file: filePayload } }] };

      const res = await sendJson(action, params);
      if (res?.status === 'ok' || res?.retcode === 0 || (res && res.retcode === undefined && !res.error && res.status !== 'failed')) {
        log.info(`图片发送成功 (${targetType} ${targetId})`);
        return { ok: true, data: res?.data };
      } else {
        const errMsg = res?.message || res?.wording || res?.error || `retcode ${res?.retcode}`;
        log.warn(`图片发送失败 (${targetType} ${targetId}): ${errMsg}`);
        return { ok: false, error: errMsg };
      }
    } catch (e) {
      log.error(`发送图片抛错 (${targetType} ${targetId}):`, e);
      return { ok: false, error: e.message };
    }
  }

  return {
    kind,
    deps,
    get selfId() { return selfId; },

    async start() {
      if (!adapterConfig.enabled) {
        updateStatus('disabled', '未启用');
        return;
      }

      isStopped = false;
      scheduler = createBackoffScheduler({
        minDelay: 1000,
        maxDelay: 30000,
        factor: 2,
        onRetry: () => {
          if (adapterConfig.mode === 'forward-ws') {
            startForwardWs().catch((e) => log.error('重连 forward-ws 失败:', e));
          }
        }
      });

      if (adapterConfig.mode === 'reverse-ws') {
        startReverseWs();
      } else {
        startForwardWs().catch((e) => log.error('启动 forward-ws 失败:', e));
      }
    },

    async stop() {
      isStopped = true;
      stopInboundWatchdog();
      if (scheduler) {
        scheduler.stop();
        scheduler = null;
      }
      if (wsClient) {
        try { wsClient.close(); } catch {}
        wsClient = null;
      }
      if (wsServerObj) {
        try { await wsServerObj.close(); } catch {}
        wsServerObj = null;
      }
      activeConn = null;
      updateStatus('disabled', '已停止');
    },

    status() {
      return { state, detail, selfId };
    },

    sendText,
    sendImage,
    sendFile,
  };
}
