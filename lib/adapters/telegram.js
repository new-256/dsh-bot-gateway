/**
 * @file lib/adapters/telegram.js
 * @description Telegram Bot 适配器，实现 getMe 信息获取、Long Polling 长轮询监听、
 *              @botUsername 提及剥离、消息切块与 429/超长重试。
 */

import { createLogger, createBackoffScheduler, splitText } from '../util.js';

/**
 * 工厂函数：创建 Telegram Bot 适配器
 * @param {string} kind - 'telegram'
 * @param {object} adapterConfig - 配置对象
 * @param {object} deps - { log, core, config }
 */
export function createAdapter(kind, adapterConfig, deps) {
  const log = deps.log || createLogger('telegram');
  const core = deps.core;

  let state = 'starting'; // starting | connected | reconnecting | error | disabled
  let detail = '初始化中';

  let botInfo = { id: '', username: '' };
  let offset = 0;
  let isStopped = false;
  let pollAbortController = null;
  let scheduler = null;

  function updateStatus(newState, newDetail) {
    state = newState;
    detail = newDetail;
    log.info(`状态变更为: ${state} (${detail})`);
  }

  function getApiBase() {
    const base = adapterConfig.apiBase || 'https://api.telegram.org';
    return base.replace(/\/+$/, '');
  }

  /**
   * 启动时通过 getMe 获取 Bot 基本信息
   */
  async function fetchGetMe() {
    const token = adapterConfig.token;
    if (!token) {
      throw new Error('未配置 Telegram Bot Token');
    }

    const url = `${getApiBase()}/bot${token}/getMe`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`getMe 失败 HTTP ${res.status}: ${errText}`);
    }

    const data = await res.json();
    if (!data.ok || !data.result) {
      throw new Error(`getMe 返回失败: ${JSON.stringify(data)}`);
    }

    botInfo = {
      id: String(data.result.id),
      username: data.result.username || '',
    };
    log.info(`Telegram getMe 成功, Bot Username: @${botInfo.username} (ID: ${botInfo.id})`);
  }

  /**
   * 处理从 getUpdates 收到的单条 Update 记录
   */
  function handleTelegramUpdate(update) {
    if (!update || !update.message) return;
    const msg = update.message;
    const text = msg.text || '';
    if (!text.trim()) return;

    const userId = String(msg.from?.id || '');
    const chatId = String(msg.chat?.id || '');
    const userName = msg.from?.username || msg.from?.first_name || userId;
    const chatType = msg.chat?.type || 'private';
    const isGroup = chatType === 'group' || chatType === 'supergroup';

    let textToProcess = text;

    if (isGroup) {
      const botUsername = botInfo.username;
      if (!botUsername) return; // 尚未获得 username，忽略

      const mentionTag = `@${botUsername}`;
      const hasMention = text.includes(mentionTag);
      const isCmdMention = text.match(new RegExp(`^/\\w+@${botUsername}`, 'i'));

      if (!hasMention && !isCmdMention) {
        return; // 未提及 bot，忽略
      }

      // 剥离 @<botUsername> 标记
      textToProcess = text.replace(new RegExp(`@${botUsername}`, 'gi'), '').trim();
    }

    log.info(`收到 Telegram 消息 (${isGroup ? '群聊' : '私聊'} ${chatId} / 用户 ${userId}): ${textToProcess}`);

    // core.onMessage 是 async：必须显式 .catch 兜住 rejection，
    // 未处理的 rejection 会打挂整个 DSH 后端；外层套 Promise.resolve 以兼容
    // 同步返回 undefined 的 core 实现（否则直接 .catch 会抛 TypeError）。
    Promise.resolve(core.onMessage({
      adapter: kind,
      chatId,
      userId,
      userName,
      text: textToProcess,
      isGroup,
      reply: async (replyText) => {
        await sendText({ type: isGroup ? 'group' : 'private', id: chatId }, replyText);
      }
    })).catch((e) => log.error('onMessage 处理失败:', e));
  }

  /**
   * 开启 Long Polling 长轮询循环
   */
  async function startPollingLoop() {
    const token = adapterConfig.token;

    while (!isStopped) {
      pollAbortController = new AbortController();
      // 客户端设定 35s 超时（服务器端 timeout 是 30s）
      const timer = setTimeout(() => pollAbortController.abort(), 35000);

      try {
        const url = `${getApiBase()}/bot${token}/getUpdates?timeout=30&offset=${offset}`;
        const res = await fetch(url, { signal: pollAbortController.signal });
        clearTimeout(timer);

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          log.error(`getUpdates 失败 HTTP ${res.status}: ${errText}`);
          updateStatus('reconnecting', `HTTP ${res.status}，稍后重试`);
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }

        const data = await res.json();
        if (data.ok && Array.isArray(data.result)) {
          if (state !== 'connected') {
            updateStatus('connected', `正在长轮询 (@${botInfo.username})`);
            scheduler.reset();
          }

          for (const update of data.result) {
            if (update.update_id >= offset) {
              offset = update.update_id + 1;
            }
            handleTelegramUpdate(update);
          }
        }
      } catch (err) {
        clearTimeout(timer);
        if (isStopped) break;

        if (err.name === 'AbortError') {
          // 正常的长轮询超时或 stop 触发，继续下一轮
          continue;
        }

        log.error('Telegram 长轮询抛错:', err);
        updateStatus('reconnecting', `轮询异常: ${err.message}`);
        scheduler.schedule();
        break; // 跳出由 scheduler 重试触发 next round
      }
    }
  }

  /**
   * 发送文本消息 (支持 3800 字符分块、429 重试、超长自动二分重切)
   */
  async function sendText(target, text, opts = {}) {
    if (!text) return { ok: true };
    if (!adapterConfig.token) return { ok: false, error: '未配置 Telegram Token' };

    const targetId = typeof target === 'string' ? target : String(target.id || '');
    const token = adapterConfig.token;
    const url = `${getApiBase()}/bot${token}/sendMessage`;

    const chunks = splitText(text, 3800);

    // 逐段发送并汇总结果：任一段确证失败即整体判失败（返回 { ok: false }），
    // 上层据此不写交付锚记，否则该内容会永不重发
    let ok = true;
    let lastErr = '';
    for (const chunk of chunks) {
      if (!chunk) continue;
      const r = await sendSingleChunk(url, targetId, chunk, 1);
      if (r && r.ok === false) {
        ok = false;
        lastErr = r.error || '发送失败';
      }
    }
    return { ok, error: lastErr };
  }

  /**
   * 发送单个分块并处理 429 / 消息过长异常
   */
  async function sendSingleChunk(url, chatId, textChunk, retryLeft = 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: textChunk,
        }),
        // 发送在任务链上：卡住会堵死该用户后续所有消息，必须带超时
        signal: AbortSignal.timeout(15000),
      });

      if (res.status === 429 && retryLeft > 0) {
        const errJson = await res.json().catch(() => ({}));
        const retryAfter = errJson.parameters?.retry_after || 3;
        log.warn(`Telegram 触发 429 限速，等待 ${retryAfter} 秒后重试...`);
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        return await sendSingleChunk(url, chatId, textChunk, retryLeft - 1);
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        // 如果遇到消息过长错误且还可以重切
        if (errText.includes('message is too long') && textChunk.length > 100) {
          log.warn('Telegram 提示消息过长，尝试切半重发...');
          const half = Math.floor(textChunk.length / 2);
          const part1 = textChunk.slice(0, half);
          const part2 = textChunk.slice(half);
          const r1 = await sendSingleChunk(url, chatId, part1, retryLeft);
          const r2 = await sendSingleChunk(url, chatId, part2, retryLeft);
          // 两个子块任一确证失败即算失败，合并结果向上传递
          return (r1 && r1.ok === false) ? r1 : r2;
        }
        log.error(`发送 Telegram 消息失败 HTTP ${res.status}: ${errText}`);
        return { ok: false, error: `HTTP ${res.status}: ${errText}`.slice(0, 200) };
      }
      return { ok: true };
    } catch (e) {
      log.error('发送 Telegram 消息抛错:', e);
      return { ok: false, error: e.message || String(e) };
    }
  }

  /**
   * 发送图片消息 (调用 Telegram sendPhoto 接口)
   */
  async function sendImage(target, imageSource, opts = {}) {
    if (!imageSource || !adapterConfig.token) return { ok: false, error: 'Missing token or image' };

    const targetId = typeof target === 'string' ? target : String(target.id || '');
    const token = adapterConfig.token;
    const url = `${getApiBase()}/bot${token}/sendPhoto`;

    try {
      const form = new FormData();
      form.append('chat_id', targetId);

      if (typeof imageSource === 'string') {
        if (imageSource.startsWith('http://') || imageSource.startsWith('https://')) {
          form.append('photo', imageSource);
        } else {
          const { readFile } = await import('node:fs/promises');
          const { basename } = await import('node:path');
          const buf = await readFile(imageSource);
          const name = basename(imageSource) || 'image.png';
          const ext = name.split('.').pop().toLowerCase();
          const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png';
          const blob = new Blob([buf], { type: mime });
          form.append('photo', blob, name);
        }
      } else if (Buffer.isBuffer(imageSource) || imageSource instanceof Uint8Array) {
        const blob = new Blob([imageSource], { type: 'image/png' });
        form.append('photo', blob, 'image.png');
      }

      const res = await fetch(url, {
        method: 'POST',
        body: form,
        // 图片是 multipart 上传（最大 20MB）：15s 会在慢网上误杀本该成功的上传，
        // 与 onebot11 文件上传的 120s 对齐。文本发送仍用 15s。
        signal: AbortSignal.timeout(120000),
      });

      if (res.ok) {
        log.info(`Telegram 图片发送成功 (${targetId})`);
        return { ok: true };
      } else {
        const errText = await res.text().catch(() => '');
        log.warn(`Telegram 发送图片失败 HTTP ${res.status}: ${errText}`);
        return { ok: false, error: `HTTP ${res.status}: ${errText}` };
      }
    } catch (e) {
      log.error('Telegram 发送图片抛错:', e);
      return { ok: false, error: e.message };
    }
  }

  /**
   * 发送文件/文档 (调用 Telegram sendDocument 接口)
   */
  async function sendFile(target, filePath, opts = {}) {
    if (!filePath || !adapterConfig.token) return { ok: false, error: 'Missing token or file' };

    const targetId = typeof target === 'string' ? target : String(target.id || '');
    const token = adapterConfig.token;
    const url = `${getApiBase()}/bot${token}/sendDocument`;

    try {
      const { readFile } = await import('node:fs/promises');
      const { basename } = await import('node:path');
      const buf = await readFile(filePath);
      const name = opts.name || basename(filePath) || 'file.bin';
      const form = new FormData();
      form.append('chat_id', targetId);
      form.append('document', new Blob([buf]), name);

      const res = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) }); // 文档上传同图片：multipart 大文件需更长超时

      if (res.ok) {
        log.info(`Telegram 文件发送成功 (${targetId}): ${name}`);
        return { ok: true };
      }
      const errText = await res.text().catch(() => '');
      log.warn(`Telegram 发送文件失败 HTTP ${res.status}: ${errText}`);
      return { ok: false, error: `HTTP ${res.status}: ${errText}` };
    } catch (e) {
      log.error('Telegram 发送文件抛错:', e);
      return { ok: false, error: e.message };
    }
  }

  return {
    kind,
    deps,

    async start() {
      if (!adapterConfig.enabled) {
        updateStatus('disabled', '未启用');
        return;
      }

      if (!adapterConfig.token) {
        updateStatus('error', '未配置 Token');
        return;
      }

      isStopped = false;
      scheduler = createBackoffScheduler({
        minDelay: 2000,
        maxDelay: 30000,
        factor: 2,
        onRetry: async () => {
          if (isStopped) return;
          try {
            await fetchGetMe();
            startPollingLoop();
          } catch (e) {
            updateStatus('error', e.message);
            scheduler.schedule();
          }
        }
      });

      try {
        await fetchGetMe();
        startPollingLoop();
      } catch (e) {
        log.error('Telegram 启动获取 getMe 失败:', e);
        updateStatus('error', e.message);
        scheduler.schedule();
      }
    },

    async stop() {
      isStopped = true;
      if (scheduler) {
        scheduler.stop();
        scheduler = null;
      }
      if (pollAbortController) {
        try { pollAbortController.abort(); } catch {}
        pollAbortController = null;
      }
      updateStatus('disabled', '已停止');
    },

    status() {
      return {
        state,
        detail: botInfo.username ? `@${botInfo.username} (${detail})` : detail,
      };
    },

    sendText,
    sendImage,
    sendFile,
  };
}
