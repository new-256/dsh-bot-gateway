/**
 * @file lib/webui.js
 * @description WebUI 路由挂载：状态页外壳 + 独立前端应用 app.js、全量设置 API 与
 *              NapCat 一键托管处理（前缀 /bot-gateway/）。
 *              前端按平台拆分为独立设置页（见 lib/webui-app.js）。
 *              安全三层防护（Loopback 校验、Host 端口比对、CSRF 防御）、
 *              服务端状态缓存（防 NapCat 风暴）与运行时热生效。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLogger } from './util.js';
import { qrPng } from './qrcode.js';
import { PERSONAS } from './users.js';

// 服务端缓存数据
let napcatStatusCache = { data: null, expiresAt: 0 };
let qrUrlCache = { data: null, expiresAt: 0 };
let qqBotInfoCache = { data: null, expiresAt: 0 };
// app.js 浏览器缓存戳：每次插件启动（含部署）换新 URL，防止部署后浏览器沿用旧脚本
const APP_JS_CACHE_V = String(Date.now());

/**
 * 获取 QQ 官方机器人信息（含扫码绑定分享链接），60s 缓存。
 * 通过 getAppAccessToken + GET /users/@me 实现。
 */
async function getQqBotInfo(getEffectiveConfig) {
  const now = Date.now();
  if (qqBotInfoCache.data && now < qqBotInfoCache.expiresAt) {
    return qqBotInfoCache.data;
  }

  const cfg = getEffectiveConfig ? getEffectiveConfig() : {};
  const qq = cfg.adapters?.qqofficial || {};
  if (!qq.appId || !qq.clientSecret) {
    return { ok: false, error: '未配置 AppID / ClientSecret，请先在下方填入并保存' };
  }

  try {
    // 1. 获取 AccessToken
    const tokenRes = await fetch('https://api.bot.qq.com/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: String(qq.appId), clientSecret: String(qq.clientSecret) }),
      signal: AbortSignal.timeout(10000),
    });
    const tokenJson = await tokenRes.json().catch(() => null);
    if (!tokenJson || !tokenJson.access_token) {
      return { ok: false, error: `获取 AccessToken 失败: HTTP ${tokenRes.status}` };
    }

    // 2. 获取机器人信息
    const meRes = await fetch('https://api.sgroup.qq.com/users/@me', {
      headers: {
        'Authorization': `QQBot ${tokenJson.access_token}`,
        'X-Union-Appid': String(qq.appId),
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!meRes.ok) {
      const errText = await meRes.text().catch(() => '');
      return { ok: false, error: `获取机器人信息失败: HTTP ${meRes.status} ${errText.slice(0, 100)}` };
    }
    const me = await meRes.json();

    const info = {
      ok: true,
      bot: {
        id: me.id || '',
        username: me.username || '',
        avatar: me.avatar || '',
        shareUrl: me.share_url || '',
      },
    };
    qqBotInfoCache = { data: info, expiresAt: now + 60000 };
    return info;
  } catch (e) {
    return { ok: false, error: `请求 QQ 官方 API 异常: ${e.message}` };
  }
}

/**
 * 安全校验：Loopback、Host 端口与 CSRF 防御
 */
function validateRequestSecurity(req) {
  // 1. Loopback 地址校验
  const remoteAddr = req.socket.remoteAddress || '';
  const isLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
  if (!isLoopback) {
    return { ok: false, status: 403, message: 'Forbidden: Direct access denied (loopback only)' };
  }

  // 2. Host 主机名校验（关键：只比端口挡不住 DNS rebinding）
  //    攻击者把域名解析到 127.0.0.1 后，浏览器视角 Host=attacker.com:<port>、
  //    Sec-Fetch-Site=same-origin、Origin 与 Host 又一致 → 第 1/3 层同时失效。
  //    因此必须显式要求 Host 主机名为回环名。
  const hostHeader = req.headers.host || '';
  const hostName = String(hostHeader).replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(hostName)) {
    return { ok: false, status: 403, message: 'Forbidden: Host not loopback' };
  }

  // 3. Host 端口校验
  const localPort = req.socket.localPort;
  if (localPort) {
    const hostPortMatch = hostHeader.match(/:(\d+)$/);
    const hostPort = hostPortMatch ? Number(hostPortMatch[1]) : (req.socket.encrypted ? 443 : 80);
    if (hostPort !== localPort) {
      return { ok: false, status: 403, message: `Forbidden: Host port mismatch (expected ${localPort})` };
    }
  }

  // 4. CSRF 防护（仅 POST：GET 里包含顶层导航打开看板本身，其 Sec-Fetch-Site 为 none，
  //    一律要求 same-origin 会把正常打开看板也挡掉。GET 的副作用面由上面的主机名校验收口。）
  if (req.method === 'POST') {
    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite) {
      if (secFetchSite !== 'same-origin') {
        return { ok: false, status: 403, message: 'Forbidden: CSRF blocked (sec-fetch-site)' };
      }
    } else {
      const origin = req.headers.origin;
      if (origin) {
        try {
          const originUrl = new URL(origin);
          if (originUrl.host !== hostHeader) {
            return { ok: false, status: 403, message: 'Forbidden: CSRF origin mismatch' };
          }
        } catch {
          return { ok: false, status: 403, message: 'Forbidden: Invalid Origin header' };
        }
      }
      // 注：对于无 Sec-Fetch-Site 且无 Origin 的纯工具请求 (如 curl / script) 放行
    }
  }

  return { ok: true };
}

// 有副作用的 GET 路由：/api/qr/onebot11/image 未命中缓存时会调 GetQQLoginQrcode()
// 生成新二维码；/api/qqofficial/bot-info 与 /api/qqofficial/qr.png 会带 clientSecret
// 外呼 QQ 官方 API 并消耗配额。它们不能纳入 POST 那套「必须 same-origin」的全局校验 ——
// 看板是顶层导航打开的，其 Sec-Fetch-Site 为 none，一律要求同源会把正常打开看板也挡掉。
// 因此只对这几个路由拒绝「显式跨站」（Sec-Fetch-Site: cross-site，即其它站点用
// <img>/fetch 拉我们这几个地址做嗅探/刷量）；看板自身的同源 img/fetch（same-origin）
// 与顶层导航（none）完全不受影响。
const SIDE_EFFECT_GET_ROUTES = new Set([
  '/bot-gateway/api/qr/onebot11/image',
  '/bot-gateway/api/qqofficial/bot-info',
  '/bot-gateway/api/qqofficial/qr.png',
]);

/** 请求体体积上限（1MB）与读取超时（15s）——两者都按异常请求处理 */
const MAX_JSON_BODY_BYTES = 1024 * 1024;
const JSON_BODY_TIMEOUT_MS = 15000;

/**
 * 读取 HTTP 请求 Body JSON（带 1MB 体积上限、15s 超时与中断监听，防慢速/超大请求拖死连接）
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let settled = false;
    let timer = null;
    // 统一出口：先置 settled 再清超时，避免超时/超限后 req.destroy() 引发的
    // aborted / error 事件二次 settle（Promise 只认第一次，多余的会被吞掉）
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    timer = setTimeout(() => {
      done(new Error(`读取请求体超时（${JSON_BODY_TIMEOUT_MS / 1000}s）`));
      req.destroy?.();
    }, JSON_BODY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('data', (chunk) => {
      size += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (size > MAX_JSON_BODY_BYTES) {
        done(new Error(`请求体过大（上限 ${MAX_JSON_BODY_BYTES / 1024 / 1024}MB）`));
        req.destroy?.();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (!body) return done(null, {});
      try {
        done(null, JSON.parse(body));
      } catch (e) {
        done(new Error(`JSON 格式非法: ${e.message}`));
      }
    });
    req.on('aborted', () => done(new Error('请求被客户端中断')));
    req.on('error', (e) => done(e));
  });
}

/**
 * 快速登录类端点的共用 uin 校验（/api/quick-login 与 /api/switch-account 共用，
 * 消除两处安全强度漂移）：格式 → NapCat 可用性 → 本机会话票据白名单。
 * 白名单是关键：不允许拿任意 QQ 号在协议层尝试顶号。
 * @param {object} napcatClient
 * @param {*} raw - 请求体里的原始 uin（类型不限）
 * @returns {Promise<string>} 校验通过的 uin 字符串
 */
async function validateUinOrThrow(napcatClient, raw) {
  const uin = String(raw ?? '');
  if (!/^\d{5,12}$/.test(uin)) throw new Error('uin 参数非法');
  if (!napcatClient || !napcatClient.isConfigured) throw new Error('NapCat 未配置或未运行');
  const list = await napcatClient.GetQuickLoginList().catch(() => []);
  if (!list.some((q) => q.uin === uin)) throw new Error('该账号不在本机快速登录列表中（需先扫码登录一次）');
  return uin;
}

/**
 * 读取前端应用脚本（webui-app.js）。每次从磁盘读取，便于无版本 bump 时热更；
 * 本地小文件，性能无影响。
 */
function readWebuiAppJs() {
  try {
    return readFileSync(fileURLToPath(new URL('./webui-app.js', import.meta.url)), 'utf8');
  } catch (e) {
    // 用 JSON.stringify 生成字面量：此前手工只转义单引号，而 Windows 的 ENOENT 消息
    // 含反斜杠路径（可能还有换行），会让兜底脚本自身语法错误，用户只看到一直转圈
    return `console.error(${JSON.stringify(`app.js 加载失败: ${String(e?.message || e)}`)});`;
  }
}

/**
 * 浏览器半边注册诊断：读 clientModules 服务的 graph()，报告 bot-gateway
 * 的 client bundle 是否进入 window.__DSH_BOOT__ 花名册（DSH 0.1.1+ 支持；
 * 更早版本无此服务时报告 unavailable，插件自身不受影响）。
 * @param {function(): object|undefined} getClientModules - 取 clientModules 服务
 * @returns {object} 诊断 JSON
 */
function inspectClientRegistration(getClientModules) {
  try {
    const svc = typeof getClientModules === 'function' ? getClientModules() : undefined;
    if (!svc || typeof svc.graph !== 'function') {
      return { available: false, registered: false, note: 'clientModules 服务不可用（DSH < 0.1.1 或未加载）' };
    }
    const graph = svc.graph();
    // compose() 返回 { rev, entries, batches }；entries 是花名册行数组。
    // 行 id 因 DSH 版本而异：0.1.1 经裸包名行注册为 'bot-gateway'；
    // 0.1.2+ 经宿主行 file:// 路径按清单名注册为 'dsh-bot-gateway'。
    const rows = Array.isArray(graph) ? graph : (graph?.entries || graph?.rows || []);
    const row = rows.find((r) => r && (r.id === 'bot-gateway' || r.id === 'dsh-bot-gateway'));
    return {
      available: true,
      registered: Boolean(row),
      row: row ? { id: row.id, url: row.url, rev: row.rev, inject: row.inject ?? null } : null,
      totalModules: rows.length,
      ids: rows.map((r) => r?.id).filter(Boolean),
    };
  } catch (e) {
    return { available: true, registered: false, error: String(e?.message || e) };
  }
}

/**
 * 挂载 WebUI 路由处理函数
 * @param {object} options
 * @param {function(): import('./core.js').Gateway} [options.getGateway]
 * @param {function(): import('./napcat.js').NapCatClient} [options.getNapcatClient]
 * @param {object} [options.napcatProc]
 * @param {object} [options.settingsStore]
 * @param {function(object): Promise<void>} [options.reconfigure]
 * @param {function(): object} [options.getEffectiveConfig]
 * @param {function(): Promise<void>} [options.onNapcatInstalled] - NapCat 安装完成后的回调
 * @param {string} [options.version] - 插件版本号（用于 app.js 缓存穿透）
 * @param {import('./core.js').Gateway} [options.gateway] - 兼容旧接口
 * @param {import('./napcat.js').NapCatClient} [options.napcatClient] - 兼容旧接口
 * @param {function(): object|undefined} [options.getClientModules] - clientModules 服务取用器（注册诊断）
 */
export function createWebuiHandler(options) {
  const log = createLogger('webui');

  const getGateway = options.getGateway || (() => options.gateway);
  const getNapcatClient = options.getNapcatClient || (() => options.napcatClient);
  const { napcatProc, settingsStore, reconfigure, getEffectiveConfig } = options;
  const pluginVersion = options.version || 'dev';

  // 保存设置的串行链（实例级，随 handler 生命周期存在）：两次保存交错会丢更新，
  // 且可能重复挂载适配器（双 Telegram 轮询 = 409 永久失聪）。链上只保留「已消化」
  // 的结果，因此某一次保存失败不会把后续保存永久挂起。
  let settingsChain = Promise.resolve();

  return async function handleWebuiRequest(req, res) {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    // 安全防护校验
    const secCheck = validateRequestSecurity(req);
    if (!secCheck.ok) {
      log.warn(`安全拦截 (${pathname}): ${secCheck.message}`);
      res.writeHead(secCheck.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(secCheck.message);
      return;
    }

    // 有副作用的 GET 路由额外拒绝「显式跨站」请求（理由见 SIDE_EFFECT_GET_ROUTES 定义处）。
    // 只挡 Sec-Fetch-Site: cross-site —— 看板自身是顶层导航（none）或同源子资源
    // （same-origin），都不会带 cross-site，因此不影响正常打开看板与二维码 img 加载。
    if (req.method === 'GET' && SIDE_EFFECT_GET_ROUTES.has(pathname)
      && req.headers['sec-fetch-site'] === 'cross-site') {
      log.warn(`安全拦截 (${pathname}): 跨站 GET 请求被拒绝`);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: cross-site GET blocked');
      return;
    }

    try {
      // 1. GET /bot-gateway/ 或 /bot-gateway -> 状态 HTML 页（外壳）
      if (pathname === '/bot-gateway' || pathname === '/bot-gateway/') {
        const html = renderStatusPageHtml(pluginVersion);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      // 1b. GET /bot-gateway/app.js -> 前端应用（独立文件，正常 JS 无转义问题）
      if (pathname === '/bot-gateway/app.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(readWebuiAppJs());
        return;
      }

      // 2. GET /bot-gateway/api/status -> 状态 JSON API
      if (pathname === '/bot-gateway/api/status') {
        const gateway = getGateway();
        const napcatClient = getNapcatClient();
        const statusData = await getCachedStatusData(gateway, napcatClient, napcatProc);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(statusData));
        return;
      }

      // 2b. GET /bot-gateway/api/client -> 浏览器半边注册诊断
      //     （读 clientModules 服务的 graph：验证 client bundle 是否进入
      //      window.__DSH_BOOT__ 花名册 —— 0.1.2+ Web 壳鉴权后外部无法
      //      直接抓取花名册，从插件内部自证最可靠）
      if (pathname === '/bot-gateway/api/client') {
        const payload = inspectClientRegistration(options.getClientModules);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
        return;
      }

      // 3. GET /bot-gateway/api/settings -> 获取全量可编辑配置
      if (pathname === '/bot-gateway/api/settings' && req.method === 'GET') {
        const effectiveConfig = getEffectiveConfig ? getEffectiveConfig() : (getGateway()?.getSanitizedConfig() || {});
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, config: effectiveConfig }));
        return;
      }

      // 4. POST /bot-gateway/api/settings -> 保存设置并触发热生效 (reconfigure)
      if (pathname === '/bot-gateway/api/settings' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const run = () => (typeof reconfigure === 'function'
            ? reconfigure(body)
            : (settingsStore ? settingsStore.save(body) : undefined));
          // 排队执行：前一次失败也要继续本次（onRejected 复用同一个 run），
          // settingsChain 只记录已消化的结果，避免一次失败让后续保存被永久跳过
          const task = settingsChain.then(run, run);
          settingsChain = task.then(() => {}, () => {});
          await task;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          log.error('保存设置失败:', e);
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 4a-0. GET /bot-gateway/api/models -> 可选模型目录（llm 注册表实时投影，
      //      用户/全局默认模型选择器的数据源；对齐 DSH 会话控制器 buildModelCatalog）
      if (pathname === '/bot-gateway/api/models' && req.method === 'GET') {
        try {
          const gateway = getGateway();
          const ctx = gateway?.ctx;
          const llm = ctx?.get?.('llm');
          if (!llm || typeof llm.listProviders !== 'function') {
            throw new Error('llm 注册表服务未就绪');
          }
          const providers = llm.listProviders();
          const groups = await Promise.all(providers.map(async (provider) => {
            try {
              const models = typeof llm.listModels === 'function'
                ? await llm.listModels(provider.id) : [];
              return {
                id: provider.id,
                name: provider.name || provider.id,
                models: (models || []).map((m) => ({ id: m.id, name: m.name || m.id })),
              };
            } catch {
              return { id: provider.id, name: provider.name || provider.id, models: [] };
            }
          }));
          const defaultModelService = ctx?.get?.('agentDefaultModel');
          const systemDefault = defaultModelService?.currentSelection?.() || {};
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            systemDefault: { provider: systemDefault.provider || '', model: systemDefault.model || '' },
            groups: groups.filter((g) => g.models.length > 0),
          }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 4a-1. GET /bot-gateway/api/media?key=&kind=&date=&q= -> 某用户媒体索引检索
      //      （data/media/index.jsonl 流式过滤，最新在前；面板排障与"曾收到什么"追溯）
      if (pathname === '/bot-gateway/api/media' && req.method === 'GET') {
        try {
          const gateway = getGateway();
          const key = urlObj.searchParams.get('key') || '';
          const rec = gateway?.users?.get?.(key);
          if (!rec) throw new Error('用户不存在或未指定 key');
          const chat = gateway.chats?.get?.(key);
          const wsDir = chat?.workspaceDir || gateway.users.userDir(rec);
          const items = await gateway.mediaStore.search(wsDir, {
            kind: urlObj.searchParams.get('kind') || '',
            date: urlObj.searchParams.get('date') || '',
            query: urlObj.searchParams.get('q') || '',
            limit: Math.min(200, Number(urlObj.searchParams.get('limit') || 50)),
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, count: items.length, items }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 4b. GET /bot-gateway/api/users -> 用户列表（档案 + 粘性会话状态合并）
      if (pathname === '/bot-gateway/api/users' && req.method === 'GET') {
        try {
          const gateway = getGateway();
          const store = gateway?.users;
          if (!store) throw new Error('用户档案存储未就绪');
          const users = store.list().map((rec) => {
            const chat = gateway.chats.get(rec.chatKey) || {};
            const taskCount = Array.from(gateway.tasks.values()).filter((t) => t.chatKey === rec.chatKey).length;
            const cons = gateway._consolidations?.get(rec.chatKey) || null;
            return {
              key: rec.chatKey,
              source: rec.source,
              account: rec.account,
              userName: rec.userName || '',
              displayName: rec.displayName || '',
              persona: rec.persona,
              model: { provider: rec.model?.provider || '', model: rec.model?.model || '' },
              blocked: Boolean(rec.blocked),
              folder: rec.folder,
              createdAt: rec.createdAt,
              lastActiveAt: rec.lastActiveAt,
              lastConsolidatedAt: rec.lastConsolidatedAt || null,
              consolidation: cons ? { status: cons.status, reason: cons.reason, startedAt: cons.startedAt } : null,
              workspaceDir: chat.workspaceDir || null,
              sessionId: chat.sessionId || null,
              taskCount,
            };
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            personas: Object.fromEntries(Object.entries(PERSONAS).map(([id, p]) => [id, { label: p.label, icon: p.icon, sandbox: p.sandbox, desc: p.desc }])),
            users,
          }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 4c. POST /bot-gateway/api/users -> 更新用户（人格/封禁/昵称）或重置工作区
      if (pathname === '/bot-gateway/api/users' && req.method === 'POST') {
        try {
          const gateway = getGateway();
          const store = gateway?.users;
          if (!store) throw new Error('用户档案存储未就绪');
          const body = await readJsonBody(req);
          const { key } = body || {};
          if (!key || !store.get(key)) throw new Error(`用户不存在: ${key}`);
          let rec = null;
          if (body.reset) {
            await gateway.resetUserWorkspace(key);
          }
          const patch = {};
          if (body.persona !== undefined) patch.persona = body.persona;
          if (body.blocked !== undefined) patch.blocked = body.blocked;
          if (body.displayName !== undefined) patch.displayName = body.displayName;
          if (body.model !== undefined) patch.model = body.model;
          const personaChanged = Object.prototype.hasOwnProperty.call(patch, 'persona');
          const modelChanged = Object.prototype.hasOwnProperty.call(patch, 'model');
          if (Object.keys(patch).length > 0) rec = await store.update(key, patch);
          // 人格切换 → 主动触发后台记忆整理（子代理按新人格重组记忆文件）
          let consolidationStarted = false;
          if (personaChanged && typeof gateway.consolidateUserMemory === 'function') {
            const label = PERSONAS[body.persona]?.label || body.persona;
            consolidationStarted = gateway.consolidateUserMemory(key, `人格切换为「${label}」后的记忆重组`);
          }
          // 手动整理触发
          if (body.consolidate && typeof gateway.consolidateUserMemory === 'function') {
            consolidationStarted = gateway.consolidateUserMemory(key, '管理员手动触发') || consolidationStarted;
          }
          // 模型切换 → 重置工作区绑定提示（模型在下次会话建立时生效；粘性会话
          // 已固定模型，重置后下一条消息即用新模型建会话）
          let modelNote = null;
          if (modelChanged) {
            const chat = gateway.chats.get(key);
            modelNote = chat?.sessionId ? 'sticky' : 'fresh';
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, user: rec, consolidationStarted, modelNote }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 4d. GET /bot-gateway/api/users/profile?key=... -> 读自进化档案
      if (pathname === '/bot-gateway/api/users/profile' && req.method === 'GET') {
        try {
          const store = getGateway()?.users;
          if (!store) throw new Error('用户档案存储未就绪');
          const key = urlObj.searchParams.get('key') || '';
          const content = await store.readProfile(key);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, content }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 4e. POST /bot-gateway/api/users/profile -> 写自进化档案
      if (pathname === '/bot-gateway/api/users/profile' && req.method === 'POST') {
        try {
          const store = getGateway()?.users;
          if (!store) throw new Error('用户档案存储未就绪');
          const body = await readJsonBody(req);
          if (!body?.key) throw new Error('缺少 key');
          await store.writeProfile(body.key, body.content ?? '');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 5. POST /bot-gateway/api/napcat/install -> 触发 NapCat 安装
      if (pathname === '/bot-gateway/api/napcat/install' && req.method === 'POST') {
        if (!napcatProc) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'NapCat 进程管理器未开启' }));
          return;
        }
        // 异步执行，立即返回；安装成功后回调 onNapcatInstalled 触发 reconfigure + 自动启动
        napcatProc.install()
          .then(() => (typeof options.onNapcatInstalled === 'function' ? options.onNapcatInstalled() : undefined))
          .catch((e) => log.error('后台 NapCat 安装失败:', e));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, message: 'NapCat 安装任务已在后台启动' }));
        return;
      }

      // 6. POST /bot-gateway/api/napcat/start -> 启动 NapCat 进程
      if (pathname === '/bot-gateway/api/napcat/start' && req.method === 'POST') {
        if (!napcatProc) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'NapCat 进程管理器未开启' }));
          return;
        }
        try {
          await napcatProc.start();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 7. POST /bot-gateway/api/napcat/stop -> 停止 NapCat 进程
      if (pathname === '/bot-gateway/api/napcat/stop' && req.method === 'POST') {
        if (!napcatProc) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'NapCat 进程管理器未开启' }));
          return;
        }
        try {
          await napcatProc.stop();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 8. GET /bot-gateway/api/qr/onebot11/image -> QQ 登录二维码（把 NapCat 返回的登录链接本地渲染为 QR）
      if (pathname === '/bot-gateway/api/qr/onebot11/image') {
        const napcatClient = getNapcatClient();
        if (!napcatClient || !napcatClient.isConfigured) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('NapCat WebUI 未配置');
          return;
        }

        const now = Date.now();
        let qrInfo = qrUrlCache.data;
        if (!qrInfo || now > qrUrlCache.expiresAt) {
          qrInfo = await napcatClient.GetQQLoginQrcode().catch(() => null);
          qrUrlCache = { data: qrInfo, expiresAt: now + (qrInfo ? 10000 : 4000) };
        }

        if (!qrInfo || !qrInfo.qrcodeUrl) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('无法获取二维码（QQ 登录模块可能尚未就绪）');
          return;
        }

        // NapCat 返回的 qrcodeUrl 是「给手机 QQ 扫的登录链接」（浏览器打开是说明页），
        // 必须把链接本身渲染成二维码图片，而不是转发页面内容
        try {
          const png = qrPng(qrInfo.qrcodeUrl, { scale: 8, quiet: 4, marginPx: 16 });
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=10' });
          res.end(png);
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`生成登录二维码失败: ${e.message}`);
        }
        return;
      }

      // 9. POST /bot-gateway/api/qr/onebot11/refresh -> 清缓存并重新拉取二维码
      if (pathname === '/bot-gateway/api/qr/onebot11/refresh' && req.method === 'POST') {
        const napcatClient = getNapcatClient();
        if (!napcatClient || !napcatClient.isConfigured) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, message: 'NapCat 未配置' }));
          return;
        }
        qrUrlCache = { data: null, expiresAt: 0 };
        // 失败必须如实上报：此前恒返回 ok:true，前端以为刷新成功却仍在看旧码，
        // 且新拿到的二维码被直接丢弃（下一次 /image 请求还要再外呼一次 NapCat）。
        // 这里把新码写回缓存供随后的 <img> 请求命中，失败则 502 + ok:false 让 UI 提示。
        let qrErr = '';
        const qr = await napcatClient.GetQQLoginQrcode().catch((e) => {
          qrErr = e?.message || String(e);
          return null;
        });
        if (!qr || !qr.qrcodeUrl) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: false,
            error: qrErr ? `刷新二维码失败: ${qrErr}` : '刷新二维码失败（QQ 登录模块可能尚未就绪）',
          }));
          return;
        }
        qrUrlCache = { data: qr, expiresAt: Date.now() + 10000 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: qr }));
        return;
      }

      // 10. POST /bot-gateway/api/quick-login -> 触发快速登录
      if (pathname === '/bot-gateway/api/quick-login' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const napcatClient = getNapcatClient();
          // 与 /api/switch-account 共用同一套校验（格式 + 可用性 + 本机会话票据白名单），
          // 修复此前只判 `!uin || !napcatClient` 造成的安全强度漂移
          const uin = await validateUinOrThrow(napcatClient, body.uin);
          await napcatClient.SetQuickLogin(uin);
          napcatStatusCache = { data: null, expiresAt: 0 };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 10a. POST /bot-gateway/api/switch-account -> 切换登录账号（QQ 已登录时顶号）
      //   官方 webui 的「切换账号」即 SetQuickLogin 协议层顶号，无登出路由；
      //   成功后 SetQuickLoginQQ 持久化首选账号，保证下次启动自动登录新号。
      if (pathname === '/bot-gateway/api/switch-account' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const napcatClient = getNapcatClient();
          // 校验逻辑与 /api/quick-login 共用（见 validateUinOrThrow），错误文案保持不变
          const uin = await validateUinOrThrow(napcatClient, body.uin);
          const result = await napcatClient.SetQuickLogin(uin);
          if (result && result.code !== undefined && result.code !== 0) {
            throw new Error(`NapCat 切换失败: ${result.message || JSON.stringify(result).slice(0, 120)}`);
          }
          // 持久化首选账号（NapCat 官方机制；失败不阻断切换结果）
          await napcatClient.SetQuickLoginQQ(uin).catch(() => null);
          napcatStatusCache = { data: null, expiresAt: 0 };
          qrUrlCache = { data: null, expiresAt: 0 };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, uin }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }

      // 11. GET /bot-gateway/api/qqofficial/bot-info -> QQ 官方机器人信息（名称/头像/分享链接）
      if (pathname === '/bot-gateway/api/qqofficial/bot-info') {
        const info = await getQqBotInfo(getEffectiveConfig);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(info));
        return;
      }

      // 12. GET /bot-gateway/api/qqofficial/qr.png -> 机器人绑定分享二维码（本地生成）
      if (pathname === '/bot-gateway/api/qqofficial/qr.png') {
        const info = await getQqBotInfo(getEffectiveConfig);
        if (!info.ok || !info.bot || !info.bot.shareUrl) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(info.ok ? '该机器人未提供分享链接' : (info.error || '机器人信息不可用'));
          return;
        }
        try {
          const png = qrPng(info.bot.shareUrl, { scale: 8, quiet: 4, marginPx: 16 });
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=60' });
          res.end(png);
          return;
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`生成二维码失败: ${e.message}`);
          return;
        }
      }

      // 404
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (e) {
      log.error('WebUI 路由处理报错:', e);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Internal Server Error: ${e.message}`);
      }
    }
  };
}

/**
 * 带 4 秒缓存机制的状态数据获取
 */
async function getCachedStatusData(gateway, napcatClient, napcatProc) {
  const adapters = gateway ? gateway.getAdapterStatuses() : [];
  const tasks = gateway ? gateway.getRecentTasks(20) : [];

  const now = Date.now();
  let napcatInfo = napcatStatusCache.data;

  if (!napcatInfo || now > napcatStatusCache.expiresAt) {
    napcatInfo = { configured: false, isLogin: false };
    if (napcatClient && napcatClient.isConfigured) {
      napcatInfo.configured = true;
      try {
        const status = await napcatClient.CheckLoginStatus();
        napcatInfo.isLogin = status.isLogin;
        napcatInfo.uin = status.uin;
        // 账号切换列表：无论是否登录都拉取（已登录时用于「切换账号」）
        const quickList = await napcatClient.GetQuickLoginList().catch(() => []);
        napcatInfo.quickLoginList = quickList;
        // NapCat 持久化的首选账号（下次启动自动登录的号）——用于标记「默认」
        napcatInfo.preferredUin = await napcatClient.GetQuickLoginQQ().catch(() => '');
        // 新版 NapCat 的 CheckLoginStatus 不返回 uin —— 用当前登录信息/快速登录列表补齐
        if (status.isLogin && !napcatInfo.uin) {
          const info = await napcatClient.GetQQLoginInfo().catch(() => null);
          if (info?.uin) {
            napcatInfo.uin = info.uin;
            napcatInfo.nick = info.nick || '';
          } else {
            napcatInfo.uin = quickList[0]?.uin || '';
          }
        }
        if (status.isLogin && !napcatInfo.nick) {
          const hit = quickList.find((q) => q.uin === napcatInfo.uin);
          if (hit) napcatInfo.nick = hit.nickName || '';
        }
      } catch (e) {
        napcatInfo.error = e.message;
      }
    }
    napcatStatusCache = { data: napcatInfo, expiresAt: now + 4000 };
  }

  // uin 兜底：onebot11 适配器通过 get_login_info 学到的 selfId（扫码登录后 WebUI API 不返回 uin）
  const ob11Status = adapters.find((a) => a.kind === 'onebot11');
  if (napcatInfo.isLogin && !napcatInfo.uin && ob11Status?.selfId && String(ob11Status.selfId) !== '0') {
    napcatInfo.uin = String(ob11Status.selfId);
  }

  let napcatProcStatus = napcatProc ? napcatProc.status() : null;

  // docker/wsl 模式下异步刷新容器/发行版运行状态（内部带 3s 缓存）
  if (napcatProc && typeof napcatProc.refreshDockerState === 'function') {
    try {
      const dockerState = await napcatProc.refreshDockerState();
      if (napcatProcStatus && (napcatProcStatus.mode === 'docker' || napcatProcStatus.mode === 'wsl')) {
        napcatProcStatus.dockerEngine = dockerState.engine;
        napcatProcStatus.running = dockerState.running;
        napcatProcStatus.installed = napcatProcStatus.installed || dockerState.exists;
        napcatProcStatus.pid = null;
      }
    } catch {}
  }

  return {
    pluginVersion: gateway?.version || 'unknown', // package.json 版本（发布语义）
    adapters,
    napcat: napcatInfo,
    napcatProc: napcatProcStatus,
    tasks,
    // 注意：此处**不要**返回 config。该字段无任何前端消费者（页面只从 /api/settings
    // 取配置），却会随每 3 秒一次的状态轮询把各平台密钥（含 NapCat WebUI token）
    // 反复下发到浏览器，属无谓的凭据暴露面。需要配置请走 /api/settings。
    // 同理不返回 now：前端零消费者（全仓 grep 无命中），每 3 秒白传一个时间戳；
    // 上面的 now 变量仍用于缓存过期判定，勿删。
  };
}

/**
 * 渲染 WebUI 外壳 HTML：顶部导航 + 7 个视图分区（表单为静态 HTML，
 * 交互逻辑在 lib/webui-app.js —— 独立文件规避模板字符串嵌套转义问题）。
 */
function renderStatusPageHtml(version) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>DSH Bot Gateway — 控制台</title>
  <style>
/* ==========================================================================
       设计令牌（Design Tokens）—— 间距 4/8/12/16/24、圆角、过渡、阴影集中定义，
       后续规则统一引用，颜色一律走 var(--dsw-alias-*, 深色回退) 跟随宿主主题。
       ========================================================================== */
    :root {
      --gw-sp-1: 4px;
      --gw-sp-2: 8px;
      --gw-sp-3: 12px;
      --gw-sp-4: 16px;
      --gw-sp-6: 24px;
      --gw-r-xs: 4px;
      --gw-r-sm: 6px;
      --gw-r-md: 8px;
      --gw-r-lg: 12px;
      --gw-r-pill: 999px;
      --gw-dur: .18s;
      --gw-ease: cubic-bezier(.4, 0, .2, 1);
      --gw-ring: 0 0 0 3px var(--dsw-alias-bg-layer-2, #243244);
      --gw-ring-accent: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #38bdf8) 24%, transparent);
      --gw-shadow-pop: 0 10px 24px -16px var(--dsw-alias-border-l3, #475569);
      /* 语义表面层：label-primary 向 bg-base 小比例混合，亮/暗自适应 —— 亮色=白页浅灰卡片，
      暗色=深页浮起卡片；解决 DSH 亮色主题 layer-1/2 全为 #fff 的「白底白卡、层级消失」 */
      --gw-surface: color-mix(in srgb, var(--dsw-alias-label-primary, #f8fafc) 5%, var(--dsw-alias-bg-base, #0f172a));
      --gw-surface-2: color-mix(in srgb, var(--dsw-alias-label-primary, #f8fafc) 9%, var(--dsw-alias-bg-base, #0f172a));
      --gw-surface-3: color-mix(in srgb, var(--dsw-alias-label-primary, #f8fafc) 14%, var(--dsw-alias-bg-base, #0f172a));
      --gw-control: var(--dsw-alias-bg-base, #0f172a);
      --gw-card-border: color-mix(in srgb, var(--dsw-alias-label-primary, #f8fafc) 14%, transparent);
      --gw-hairline: color-mix(in srgb, var(--dsw-alias-label-primary, #f8fafc) 12%, transparent);
    }
    *, *::before, *::after { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; }
    body {
      font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif);
      background: var(--dsw-alias-bg-base, #0f172a);
      color: var(--dsw-alias-label-primary, #f8fafc);
      margin: 0;
      padding: 0 0 var(--gw-sp-6) 0;
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    /* 内嵌在 DSH 设置面板时：底色透明，让面板自身层级背景透出，观感原生 */
    body.dsh-embedded { background: transparent; }
    input, select, textarea, button { font-family: inherit; }
    a { color: var(--dsw-alias-state-business-primary, #38bdf8); text-decoration: none; transition: color var(--gw-dur) var(--gw-ease); }
    a:hover { text-decoration: underline; }
    a:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #38bdf8); outline-offset: 2px; border-radius: var(--gw-r-xs); }
    *::-webkit-scrollbar { width: 11px; height: 11px; }
    *::-webkit-scrollbar-track { background: transparent; }
    *::-webkit-scrollbar-thumb {
      /* 用中性中间调（label-secondary）+ 半透明，保证亮/暗主题下都可见；
         亮色主题下原 scrollbar-bg-l2 令牌接近白色，在浅底上几乎看不见滑条。 */
      background: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 55%, transparent);
      background-clip: padding-box;
      border: 3px solid transparent;
      border-radius: var(--gw-r-pill);
    }
    *::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 80%, transparent); background-clip: padding-box; }
    /* Firefox：同样给一个主题中性的可见滚动条 */
    * { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 55%, transparent) transparent; }

    /* ---------- 布局与页头 ---------- */
    .wrap { max-width: 1080px; margin: 0 auto; padding: var(--gw-sp-6); }
    .page-head { display: flex; align-items: flex-start; gap: var(--gw-sp-4); flex-wrap: wrap; }
    h1 {
      font-size: 21px;
      font-weight: 650;
      letter-spacing: -.01em;
      margin: 0;
      color: var(--dsw-alias-label-primary, #f8fafc);
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .brand-mark {
      width: 26px;
      height: 26px;
      flex: none;
      position: relative;
      border-radius: var(--gw-r-md);
      background: var(--dsw-alias-button-primary-fill, #0284c7);
      box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l3, #475569);
    }
    .brand-mark::after {
      content: '';
      position: absolute;
      inset: 7px;
      border-radius: 3px;
      background: var(--dsw-alias-label-primary-inverted, #fff);
      opacity: .92;
    }
    .subtitle { color: var(--dsw-alias-label-secondary, #94a3b8); font-size: 13px; margin-top: 6px; }
    /* ---------- 主题模式分段控件（跟随/浅色/深色） ---------- */
    .theme-seg { display: inline-flex; align-items: center; gap: 2px; margin-left: auto; align-self: flex-start; padding: 3px; background: var(--gw-surface-2); border: 1px solid var(--gw-card-border); border-radius: var(--gw-r-pill); }
    .theme-opt { border: none; background: transparent; color: var(--dsw-alias-label-secondary, #94a3b8); font-size: 12px; font-weight: 500; font-family: inherit; padding: 4px 10px; border-radius: var(--gw-r-pill); cursor: pointer; white-space: nowrap; transition: color var(--gw-dur) var(--gw-ease), background var(--gw-dur) var(--gw-ease); }
    .theme-opt:hover { color: var(--dsw-alias-label-primary, #f8fafc); }
    .theme-opt:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #38bdf8); outline-offset: 1px; }
    .theme-opt.active { background: var(--dsw-alias-bg-base, #0f172a); color: var(--dsw-alias-label-primary, #f8fafc); box-shadow: var(--gw-shadow-pop); }
    /* 强制主题（非 auto）时 body 自绘背景：不能透明露出宿主底色，否则明暗错配 */
    body.gw-forced { background: var(--dsw-alias-bg-base, #0f172a); }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: var(--gw-sp-1);
      background: var(--dsw-alias-button-primary-fill, #0284c7);
      color: var(--dsw-alias-label-primary-inverted, #fff);
      padding: 2px 9px;
      border-radius: var(--gw-r-pill);
      border: 1px solid transparent;
      border-color: color-mix(in srgb, var(--dsw-alias-label-primary-inverted, #fff) 24%, transparent);
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.7;
      white-space: nowrap;
    }
    #version-tag {
      background: var(--gw-surface-2);
      color: var(--dsw-alias-label-secondary, #94a3b8);
      border-color: var(--dsw-alias-border-l2, #334155);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-weight: 500;
      letter-spacing: .01em;
    }

    /* ---------- 顶部导航 ---------- */
    .navbar {
      display: flex;
      flex-wrap: wrap;          /* 窄容器（如内嵌 iframe）下自动换行，保证所有平台标签都可见可点 */
      gap: 4px 2px;             /* 行间距 4px，列间距 2px */
      margin: var(--gw-sp-6) 0 0 0;
      padding: 0 var(--gw-sp-1);
      border-bottom: 1px solid var(--dsw-alias-border-l2, #334155);
    }
    .nav-item {
      position: relative;
      flex: none;               /* 换行时不被压缩 */
      padding: 9px 14px;
      cursor: pointer;
      font-size: 13.5px;
      font-weight: 500;
      font-family: inherit;
      color: var(--dsw-alias-label-secondary, #94a3b8);
      border: none;
      background: none;
      border-radius: var(--gw-r-md) var(--gw-r-md) 0 0;
      margin-bottom: -1px;
      white-space: nowrap;
      transition: color var(--gw-dur) var(--gw-ease), background var(--gw-dur) var(--gw-ease);
    }
    .nav-item:hover { color: var(--dsw-alias-label-primary, #e2e8f0); background: var(--gw-surface); }
    .nav-item:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #38bdf8); outline-offset: -2px; border-radius: var(--gw-r-md); }
    .nav-item.active {
      color: var(--dsw-alias-state-business-primary, #38bdf8);
      font-weight: 600;
      background: var(--gw-surface);
      background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #38bdf8) 14%, transparent);
    }
    .nav-item.active::after {
      content: '';
      position: absolute;
      left: 12px;
      right: 12px;
      bottom: -1px;
      height: 2px;
      border-radius: 2px 2px 0 0;
      background: var(--dsw-alias-state-business-primary, #38bdf8);
    }
    .nav-sep { flex: none; align-self: center; width: 1px; height: 16px; margin: 0 6px; background: var(--dsw-alias-border-l2, #334155); }

    /* ---------- 视图与标题阶梯 ---------- */
    .view { animation: gw-fade var(--gw-dur) var(--gw-ease) both; }
    @keyframes gw-fade { from { opacity: 0; transform: translateY(2px); } to { opacity: 1; transform: none; } }
    @keyframes gw-spin { to { transform: rotate(360deg); } }
    h2 {
      display: flex;
      align-items: center;
      gap: var(--gw-sp-2);
      font-size: 15px;
      font-weight: 650;
      letter-spacing: -.005em;
      margin: var(--gw-sp-6) 0 var(--gw-sp-3) 0;
      padding-bottom: var(--gw-sp-2);
      color: var(--dsw-alias-label-primary, #e2e8f0);
      border-bottom: 1px solid var(--dsw-alias-border-l2, #334155);
    }

    /* ---------- 网格 ---------- */
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: var(--gw-sp-4); margin-bottom: var(--gw-sp-6); align-items: start; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: var(--gw-sp-3) var(--gw-sp-4); margin-bottom: var(--gw-sp-4); align-items: start; }

    /* ---------- 卡片 ---------- */
    .card {
      background: var(--gw-surface);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      border-radius: var(--gw-r-lg);
      padding: var(--gw-sp-4);
      min-width: 0;
      transition: border-color var(--gw-dur) var(--gw-ease), background var(--gw-dur) var(--gw-ease), box-shadow var(--gw-dur) var(--gw-ease), transform var(--gw-dur) var(--gw-ease);
    }
    .view > .card + .card { margin-top: var(--gw-sp-4); }
    .card > .save-bar, .card > .notice { margin-top: var(--gw-sp-4); }
    .card h3 {
      position: relative;
      margin: 0 0 var(--gw-sp-3) 0;
      padding: 0 0 10px 12px;
      font-size: 14px;
      font-weight: 650;
      line-height: 1.4;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: var(--gw-sp-2);
      border-bottom: 1px solid var(--dsw-alias-border-l2, #334155);
    }
    .card h3::before {
      content: '';
      position: absolute;
      left: 0;
      top: 2px;
      bottom: 10px;
      width: 3px;
      border-radius: 2px;
      background: var(--dsw-alias-state-business-primary, #38bdf8);
      opacity: .8;
    }
    .overview-card { cursor: pointer; }
    .overview-card:hover {
      border-color: var(--dsw-alias-state-business-primary, #38bdf8);
      transform: translateY(-1px);
      box-shadow: var(--gw-shadow-pop);
    }
    .overview-card:active { transform: translateY(0); }
    .overview-card h3 span:last-child { display: inline-flex; align-items: center; font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-secondary, #94a3b8); }
    .ov-detail { font-size: 13px; color: var(--dsw-alias-label-secondary, #94a3b8); min-height: 18px; line-height: 1.5; }
    .ov-sub { font-size: 12px; color: var(--dsw-alias-label-tertiary, #64748b); margin-top: var(--gw-sp-1); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .ov-link { font-size: 12px; font-weight: 500; color: var(--dsw-alias-state-business-primary, #38bdf8); margin-top: var(--gw-sp-3); opacity: .85; transition: opacity var(--gw-dur) var(--gw-ease); }
    .overview-card:hover .ov-link { opacity: 1; }

    /* ---------- 状态点 / 状态条 ---------- */
    .status-dot { display: inline-block; width: 8px; height: 8px; flex: none; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
    .dot-connected { background: var(--dsw-alias-state-success-primary, #22c55e); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 22%, transparent); }
    .dot-starting { background: var(--dsw-alias-state-warn-primary, #eab308); }
    .dot-reconnecting { background: var(--dsw-alias-state-warn-primary, #f97316); }
    .dot-error { background: var(--dsw-alias-state-error-primary, #ef4444); }
    .dot-disabled { background: var(--dsw-alias-label-tertiary, #64748b); }
    .dot-waiting-login { background: var(--dsw-alias-state-warn-primary, #a855f7); }
    .statusbar {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      min-height: 44px;
      background: var(--gw-surface);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      border-radius: var(--gw-r-md);
      padding: 10px var(--gw-sp-4);
      margin-bottom: var(--gw-sp-4);
      font-size: 13.5px;
    }
    .statusbar strong { font-weight: 600; }
    .sb-detail { color: var(--dsw-alias-label-secondary, #94a3b8); font-size: 12.5px; }
    .sb-detail:not(:first-child) { border-left: 1px solid var(--dsw-alias-border-l2, #334155); padding-left: 10px; }
    .sb-ok { color: var(--dsw-alias-state-success-primary, #22c55e); }
    .sb-warn { color: var(--dsw-alias-state-warn-primary, #a855f7); }

    /* ---------- 文本层级 / 空态 ---------- */
    .muted { color: var(--dsw-alias-label-tertiary, #64748b); font-size: 13px; }
    .row-loading { display: inline-flex; align-items: center; gap: var(--gw-sp-2); }
    .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: var(--gw-sp-2);
      padding: var(--gw-sp-4);
      text-align: center;
      color: var(--dsw-alias-label-tertiary, #64748b);
      font-size: 13px;
    }
    .empty-title { color: var(--dsw-alias-label-secondary, #94a3b8); font-size: 13.5px; font-weight: 500; }
    .empty-hint { font-size: 12.5px; line-height: 1.7; max-width: 460px; color: var(--dsw-alias-label-tertiary, #64748b); }
    .spinner {
      display: inline-block;
      width: 15px;
      height: 15px;
      flex: none;
      border-radius: 50%;
      border: 2px solid var(--dsw-alias-border-l2, #334155);
      border-top-color: var(--dsw-alias-state-business-primary, #38bdf8);
      animation: gw-spin .8s linear infinite;
    }

    /* ---------- 表格 ---------- */
    .table-wrap { width: 100%; max-height: 62vh; overflow: auto; border-radius: var(--gw-r-md); }
    table { width: 100%; border-collapse: separate; border-spacing: 0; margin-top: var(--gw-sp-2); font-size: 13px; }
    th, td { text-align: left; padding: 10px 12px; vertical-align: middle; }
    thead th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: var(--gw-surface);
      color: var(--dsw-alias-label-secondary, #94a3b8);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: .02em;
      white-space: nowrap;
      box-shadow: inset 0 -1px 0 0 var(--dsw-alias-border-l2, #334155);
    }
    tbody td { box-shadow: inset 0 -1px 0 0 var(--dsw-alias-border-l2, #334155); overflow-wrap: anywhere; word-break: break-word; }
    tbody tr:last-child td { box-shadow: none; }
    tbody tr { transition: background var(--gw-dur) var(--gw-ease); }
    tbody tr:hover { background: var(--dsw-alias-bg-layer-2, #243244); background: color-mix(in srgb, var(--dsw-alias-label-primary, #e2e8f0) 5%, transparent); }
    tbody td[colspan] { text-align: center; padding: var(--gw-sp-4); color: var(--dsw-alias-label-tertiary, #64748b); }
    td select {
      max-width: 100%;
      min-width: 96px;
      padding: 5px 8px;
      font-size: 12.5px;
      border-radius: var(--gw-r-sm);
      background: var(--dsw-alias-bg-base, #0f172a);
      color: var(--dsw-alias-label-primary, #f8fafc);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      transition: border-color var(--gw-dur) var(--gw-ease), box-shadow var(--gw-dur) var(--gw-ease);
    }
    td select:hover { border-color: var(--dsw-alias-border-l3, #475569); }
    td select:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary, #38bdf8); box-shadow: var(--gw-ring-accent); }
    td .btn { min-height: 28px; padding: 4px 10px; font-size: 12px; }

    /* ---------- 扫码 / 二维码 ---------- */
    .qr-box {
      margin-top: var(--gw-sp-3);
      padding: var(--gw-sp-4);
      text-align: center;
      background: var(--dsw-alias-bg-base, #0f172a);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      border-radius: var(--gw-r-md);
    }
    .qr-caption { font-size: 12.5px; color: var(--dsw-alias-label-secondary, #94a3b8); margin-bottom: var(--gw-sp-3); }
    .qr-frame {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 10px;
      border-radius: var(--gw-r-lg);
      background: var(--dsw-alias-label-primary-inverted, #fff);
      box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2, #334155);
    }
    .qr-img { display: block; width: 160px; height: 160px; border: none; border-radius: var(--gw-r-sm); }
    .qr-actions { margin-top: var(--gw-sp-3); }
    .qr-quicklogin { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--gw-sp-2); margin-top: var(--gw-sp-3); }
    .qr-quicklogin-label { font-size: 12px; color: var(--dsw-alias-label-tertiary, #64748b); }
    /* ---------- 账号切换胶囊（头像+昵称，当前号标记禁用） ---------- */
    .acct-switch { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--gw-sp-2); margin-top: var(--gw-sp-3); }
    .acct-switch-label { font-size: 12px; color: var(--dsw-alias-label-tertiary, #64748b); }
    .acct-chip { display: inline-flex; align-items: center; gap: 8px; padding: 5px 12px 5px 6px; border: 1px solid var(--gw-card-border); border-radius: var(--gw-r-pill); background: var(--gw-surface-2); color: var(--dsw-alias-label-primary, #e2e8f0); font-family: inherit; font-size: 13px; cursor: pointer; transition: background var(--gw-dur) var(--gw-ease), border-color var(--gw-dur) var(--gw-ease); }
    .acct-chip:hover:not(:disabled) { background: var(--gw-surface-3); border-color: var(--dsw-alias-border-l3, #475569); }
    .acct-chip:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #38bdf8); outline-offset: 1px; }
    .acct-chip-cur { cursor: default; opacity: .75; }
    .acct-face { width: 26px; height: 26px; border-radius: 50%; object-fit: cover; flex: none; background: var(--gw-surface-3); }
    .acct-face-ph { display: inline-flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary, #94a3b8); }
    .acct-name { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .acct-tag { font-size: 11px; color: var(--dsw-alias-state-success-primary, #22c55e); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 40%, transparent); border-radius: var(--gw-r-pill); padding: 0 7px; line-height: 16px; }
    .acct-tag-def { color: var(--dsw-alias-state-business-primary, #38bdf8); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #38bdf8) 40%, transparent); }
    .qr-state {
      padding: var(--gw-sp-4);
      text-align: center;
      background: var(--dsw-alias-bg-base, #0f172a);
      border: 1px dashed var(--dsw-alias-border-l2, #334155);
      border-radius: var(--gw-r-md);
    }
    .qr-state-title { display: flex; align-items: center; justify-content: center; gap: var(--gw-sp-2); font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-label-primary, #e2e8f0); }
    .qr-state-hint { margin-top: 6px; font-size: 12.5px; line-height: 1.7; color: var(--dsw-alias-label-secondary, #94a3b8); }
    .qr-state-ok {
      border-style: solid;
      border-color: var(--dsw-alias-state-success-primary, #22c55e);
      color: var(--dsw-alias-state-success-primary, #22c55e);
      font-size: 13.5px;
    }
    .qr-state-warn {
      border-style: solid;
      border-color: var(--dsw-alias-state-warn-primary, #eab308);
    }
    .qr-state-warn .qr-state-title { color: var(--dsw-alias-state-warn-primary, #eab308); }
    /* 二维码未就绪：等待提示绝对居中于 qr-frame，图片淡化不闪裂 */
    .qr-spinner {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 12.5px;
      color: var(--dsw-alias-label-secondary, #94a3b8);
      animation: gw-pulse 1.6s ease-in-out infinite;
    }
    .qr-img-pending { opacity: .25; transition: opacity var(--gw-dur) var(--gw-ease); }
    @keyframes gw-pulse { 0%, 100% { opacity: .55; } 50% { opacity: 1; } }

    /* ---------- 按钮体系：主 / 次 / 危险 / 幽灵 ---------- */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 32px;
      padding: 7px 14px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 550;
      white-space: nowrap;
      cursor: pointer;
      border-radius: var(--gw-r-sm);
      background: var(--gw-surface-2);
      color: var(--dsw-alias-label-primary, #f8fafc);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      transition: background var(--gw-dur) var(--gw-ease), border-color var(--gw-dur) var(--gw-ease), color var(--gw-dur) var(--gw-ease), transform .08s var(--gw-ease);
    }
    .btn:hover { background: var(--gw-surface-3); border-color: var(--dsw-alias-border-l3, #475569); }
    .btn:active { transform: translateY(1px); }
    .btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #38bdf8); outline-offset: 2px; }
    .btn:disabled, .btn[disabled] { opacity: .5; cursor: not-allowed; transform: none; }
    .btn.primary, .btn-save {
      background: var(--dsw-alias-button-primary-fill, #0284c7);
      color: var(--dsw-alias-label-primary-inverted, #fff);
      border-color: transparent;
      font-weight: 600;
    }
    .btn.primary:hover, .btn-save:hover { background: var(--dsw-alias-interactive-bg-hover, #0369a1); border-color: transparent; }
    .btn-danger { background: var(--dsw-alias-state-error-primary, #dc2626); color: var(--dsw-alias-label-primary-inverted, #fff); border-color: transparent; }
    .btn-danger:hover { background: var(--dsw-alias-state-error-primary, #b91c1c); border-color: transparent; }
    .btn-ghost { background: transparent; color: var(--dsw-alias-label-secondary, #94a3b8); border-color: var(--dsw-alias-border-l2, #334155); }
    .btn-ghost:hover { background: var(--gw-surface-2); color: var(--dsw-alias-label-primary, #f8fafc); }
    .btn-save { padding: 10px 22px; font-size: 14px; }
    .save-bar {
      display: flex;
      justify-content: flex-end;
      margin-top: var(--gw-sp-6);
      padding-top: var(--gw-sp-4);
      border-top: 1px solid var(--dsw-alias-border-l2, #334155);
    }

    /* ---------- 提示条 ---------- */
    .notice {
      background: var(--gw-surface);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      border-left: 3px solid var(--dsw-alias-state-business-primary, #38bdf8);
      border-radius: var(--gw-r-md);
      padding: var(--gw-sp-3) var(--gw-sp-4);
      margin-top: var(--gw-sp-6);
      font-size: 13px;
      line-height: 1.7;
      color: var(--dsw-alias-label-secondary, #94a3b8);
    }
    .notice strong { color: var(--dsw-alias-label-primary, #e2e8f0); font-weight: 600; }

    /* ---------- 进度条 ---------- */
    .progress-bar-bg { width: 100%; height: 6px; margin-top: var(--gw-sp-2); overflow: hidden; background: var(--dsw-alias-border-l2, #334155); border-radius: var(--gw-r-pill); }
    .progress-bar-fill { width: 0%; height: 100%; background: var(--dsw-alias-state-business-primary, #38bdf8); border-radius: var(--gw-r-pill); transition: width .35s var(--gw-ease); }

    /* ---------- 表单 ---------- */
    .form-group { margin-bottom: var(--gw-sp-4); min-width: 0; }
    .form-group > label:not(.checkbox-label):not(.switch) {
      display: block;
      margin-bottom: 6px;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    .form-control {
      width: 100%;
      min-height: 34px;
      padding: 8px 10px;
      font-family: inherit;
      font-size: 13px;
      border-radius: var(--gw-r-sm);
      background: var(--dsw-alias-bg-base, #0f172a);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      color: var(--dsw-alias-label-primary, #f8fafc);
      transition: border-color var(--gw-dur) var(--gw-ease), box-shadow var(--gw-dur) var(--gw-ease), background var(--gw-dur) var(--gw-ease);
    }
    .form-control::placeholder { color: var(--dsw-alias-label-tertiary, #64748b); }
    .form-control:hover { border-color: var(--dsw-alias-border-l3, #475569); }
    .form-control:focus, .form-control:focus-visible {
      outline: none;
      border-color: var(--dsw-alias-state-business-primary, #38bdf8);
      box-shadow: var(--gw-ring-accent);
    }
    textarea.form-control { min-height: 64px; line-height: 1.6; resize: vertical; }
    select.form-control { cursor: pointer; }
    input[type="checkbox"] { width: 15px; height: 15px; margin: 0; flex: none; cursor: pointer; accent-color: var(--dsw-alias-button-primary-fill, #0284c7); }
    input[type="checkbox"]:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #38bdf8); outline-offset: 2px; }
    .checkbox-label {
      display: flex;
      align-items: center;
      gap: var(--gw-sp-2);
      margin-left: calc(var(--gw-sp-2) * -1);
      padding: 6px var(--gw-sp-2);
      border-radius: var(--gw-r-sm);
      font-size: 13px;
      color: var(--dsw-alias-label-primary, #e2e8f0);
      cursor: pointer;
      transition: background var(--gw-dur) var(--gw-ease);
    }
    .checkbox-label:hover { background: var(--gw-surface-2); }
    .switch {
      display: flex;
      align-items: flex-start;
      gap: var(--gw-sp-2);
      margin-left: calc(var(--gw-sp-2) * -1.25);
      padding: var(--gw-sp-2) calc(var(--gw-sp-2) * 1.25);
      border: 1px solid transparent;
      border-radius: var(--gw-r-sm);
      font-size: 12.5px;
      line-height: 1.6;
      color: var(--dsw-alias-label-secondary, #94a3b8);
      cursor: pointer;
      transition: background var(--gw-dur) var(--gw-ease), border-color var(--gw-dur) var(--gw-ease);
    }
    .switch:hover { background: var(--gw-surface-2); border-color: var(--dsw-alias-border-l2, #334155); }
    .switch input[type="checkbox"] { margin-top: 2px; }

    /* ---------- 辅助说明 ---------- */
    .hint { margin-top: var(--gw-sp-2); font-size: 12.5px; line-height: 1.7; color: var(--dsw-alias-label-secondary, #94a3b8); }
    .hint strong { color: var(--dsw-alias-label-primary, #e2e8f0); font-weight: 600; }
    .view > .hint { border-left: 2px solid var(--dsw-alias-border-l2, #334155); padding-left: var(--gw-sp-3); }
    code {
      padding: 1px 5px;
      border-radius: var(--gw-r-xs);
      background: var(--dsw-alias-bg-base, #0f172a);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }

    /* ---------- 用户自进化档案编辑器 ---------- */
    #profile-content {
      padding: 10px 12px;
      line-height: 1.65;
      border-radius: var(--gw-r-md);
      background: var(--dsw-alias-bg-base, #0f172a);
      border: 1px solid var(--dsw-alias-border-l2, #334155);
      color: var(--dsw-alias-label-primary, #f8fafc);
      resize: vertical;
      transition: border-color var(--gw-dur) var(--gw-ease), box-shadow var(--gw-dur) var(--gw-ease);
    }
    #profile-content:hover { border-color: var(--dsw-alias-border-l3, #475569); }
    #profile-content:focus { outline: none; border-color: var(--dsw-alias-state-business-primary, #38bdf8); box-shadow: var(--gw-ring-accent); }

    /* ---------- 响应式（窄屏） ---------- */
    @media (max-width: 720px) {
      .wrap { padding: var(--gw-sp-4); }
      h1 { font-size: 19px; }
      /* 导航在窄屏同样自动换行（见 .navbar flex-wrap:wrap），不再横向裁切 */
      .grid, .grid-2 { grid-template-columns: 1fr; }
      .table-wrap { max-height: none; }
      .table-wrap table { min-width: 680px; }
      .save-bar { justify-content: stretch; }
      .save-bar .btn { width: 100%; }
      .statusbar { font-size: 13px; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; }
    }
  </style>
  <script>
    /* ==========================================================================
       主题管理器（三模式：auto 跟随 DSH / light 强制浅色 / dark 强制深色）
       - auto：从父文档 <body> 继承 --dsw-* 令牌（DSH 把令牌定义在 body 上，
         <html> 不继承子元素自定义属性，必须读 body）；换肤经 MutationObserver 实时跟随。
       - light/dark：用 GW_PALETTES（取自 DSH 官方双主题实值）覆盖全部令牌，
         body 自绘背景（gw-forced），不再透明露出宿主底色。
       - 选择持久化 localStorage(gw-theme-mode)；独立打开时 auto 走 CSS 内置深色回退。
       ========================================================================== */
    (function () {
      var TOKENS = ['--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3',
        '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary', '--dsw-alias-label-primary-inverted',
        '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-border-l3', '--dsw-alias-border-l4',
        '--dsw-alias-state-business-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-error-primary', '--dsw-alias-state-warn-primary',
        '--dsw-alias-link', '--dsw-alias-interactive-bg-hover', '--dsw-alias-interactive-bg-active', '--dsw-alias-button-primary-fill',
        '--dsw-alias-scrollbar-bg-l2', '--dsw-alias-scrollbar-hover-l2', '--dsw-font-family'];
      /* 调色板 = DSH 亮/暗双主题的真实解析值（提取自 dsh-client-ui-theme 编译产物） */
      var GW_PALETTES = {
        light: {
          '--dsw-alias-bg-base': '#ffffff', '--dsw-alias-bg-layer-1': '#ffffff', '--dsw-alias-bg-layer-2': '#ffffff', '--dsw-alias-bg-layer-3': '#f5f6f7',
          '--dsw-alias-label-primary': '#0f1115', '--dsw-alias-label-secondary': '#61666b', '--dsw-alias-label-tertiary': '#81858c', '--dsw-alias-label-primary-inverted': '#ffffff',
          '--dsw-alias-border-l1': '#0000000f', '--dsw-alias-border-l2': '#0000001a', '--dsw-alias-border-l3': '#0000001f', '--dsw-alias-border-l4': '#00000029',
          '--dsw-alias-state-business-primary': '#4176e6', '--dsw-alias-state-success-primary': '#22c55e', '--dsw-alias-state-error-primary': '#ec1313', '--dsw-alias-state-warn-primary': '#f59e0b',
          '--dsw-alias-link': '#4176e6', '--dsw-alias-interactive-bg-hover': '#2631480f', '--dsw-alias-interactive-bg-active': '#2631481a', '--dsw-alias-button-primary-fill': '#0f1115',
          '--dsw-alias-scrollbar-bg-l2': '#e5e5e5', '--dsw-alias-scrollbar-hover-l2': '#d4d4d4', 'color-scheme': 'light'
        },
        dark: {
          '--dsw-alias-bg-base': '#151517', '--dsw-alias-bg-layer-1': '#232324', '--dsw-alias-bg-layer-2': '#2c2c2e', '--dsw-alias-bg-layer-3': '#353638',
          '--dsw-alias-label-primary': '#f9fafb', '--dsw-alias-label-secondary': '#cfd3d6', '--dsw-alias-label-tertiary': '#adb2b8', '--dsw-alias-label-primary-inverted': '#353638',
          '--dsw-alias-border-l1': '#ffffff0f', '--dsw-alias-border-l2': '#ffffff1f', '--dsw-alias-border-l3': '#ffffff29', '--dsw-alias-border-l4': '#ffffff33',
          '--dsw-alias-state-business-primary': '#7aaaff', '--dsw-alias-state-success-primary': '#22c55e', '--dsw-alias-state-error-primary': '#f25a5a', '--dsw-alias-state-warn-primary': '#f59e0b',
          '--dsw-alias-link': '#7aaaff', '--dsw-alias-interactive-bg-hover': '#ffffff14', '--dsw-alias-interactive-bg-active': '#ffffff24', '--dsw-alias-button-primary-fill': '#f9fafb',
          '--dsw-alias-scrollbar-bg-l2': '#545557', '--dsw-alias-scrollbar-hover-l2': '#65676b', 'color-scheme': 'dark'
        }
      };
      var mode = 'auto';
      try { var m0 = localStorage.getItem('gw-theme-mode'); if (m0 === 'light' || m0 === 'dark' || m0 === 'auto') mode = m0; } catch (e) {}
      var retried = 0;
      function isEmbedded() { try { return window.self !== window.top; } catch (e) { return false; } }
      function isDarkColor(c) {
        var hex = String(c).trim().replace(/^#/, '');
        if (hex.length === 3) hex = hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2];
        if (hex.length < 6) return true;
        var r = parseInt(hex.slice(0,2),16), g = parseInt(hex.slice(2,4),16), b = parseInt(hex.slice(4,6),16);
        if (isNaN(r)||isNaN(g)||isNaN(b)) return true;
        return (0.299*r + 0.587*g + 0.114*b) / 255 < 0.5;
      }
      function readParentTokens() {
        if (!isEmbedded()) return null;
        var p = window.parent;
        if (!p.document.body) return null;
        var pcs = p.getComputedStyle(p.document.body);
        var out = {};
        for (var i = 0; i < TOKENS.length; i++) {
          var v = pcs.getPropertyValue(TOKENS[i]).trim();
          if (v) out[TOKENS[i]] = v;
        }
        return out;
      }
      function apply() {
        var root = document.documentElement;
        var map = null;
        if (mode === 'auto') {
          map = readParentTokens();
          if (!map) {
            if (isEmbedded() && retried++ < 40) setTimeout(apply, 50); // 内嵌但父 body 未就绪：重试 ~2s
            map = { 'color-scheme': 'dark' }; // 独立打开：走 CSS 内置深色回退，原生控件同步深色
          } else {
            var bg = map['--dsw-alias-bg-base'] || '#0f172a';
            map['color-scheme'] = isDarkColor(bg) ? 'dark' : 'light'; // 原生控件（滚动条/复选框/下拉）同步明暗
          }
        } else {
          map = GW_PALETTES[mode];
        }
        for (var i = 0; i < TOKENS.length; i++) {
          var k = TOKENS[i];
          if (map[k]) root.style.setProperty(k, map[k]); else root.style.removeProperty(k);
        }
        if (map['color-scheme']) root.style.setProperty('color-scheme', map['color-scheme']); else root.style.removeProperty('color-scheme');
        root.setAttribute('data-gw-mode', mode);
        var b = document.body;
        if (b) {
          b.classList.toggle('gw-forced', mode !== 'auto');
          if (isEmbedded()) b.classList.add('dsh-embedded');
        }
        var opts = document.querySelectorAll('.theme-opt');
        for (var j = 0; j < opts.length; j++) {
          opts[j].classList.toggle('active', opts[j].getAttribute('data-mode') === mode);
        }
      }
      window.setGwTheme = function (m) {
        mode = (m === 'light' || m === 'dark') ? m : 'auto';
        try { localStorage.setItem('gw-theme-mode', mode); } catch (e) {}
        apply();
      };
      apply();
      document.addEventListener('DOMContentLoaded', apply);
      try {
        if (isEmbedded()) {
          var mo = new MutationObserver(function () { if (mode === 'auto') apply(); });
          // 主题切换属性（data-ds-dark-theme / 换肤）挂在父 body 上；subtree 覆盖 body 及其后代
          mo.observe(window.parent.document.documentElement, { attributes: true, subtree: true, attributeFilter: ['class', 'style', 'data-ds-dark-theme', 'data-theme'] });
        }
      } catch (e) {}
      window.addEventListener('resize', function () { if (mode === 'auto') apply(); });
    })();
  </script>
</head>
<body>
  <div class="wrap">
    <header class="page-head">
      <div>
        <h1><span class="brand-mark" aria-hidden="true"></span>DSH Bot Gateway <span class="badge" id="version-tag">v${version}</span></h1>
        <div class="subtitle">IM 跨平台接入 · 每个平台独立设置页 · 保存即热生效</div>
      </div>
      <div class="theme-seg" role="group" aria-label="主题模式">
        <button type="button" class="theme-opt" data-mode="auto" title="跟随 DSH 全局主题" onclick="setGwTheme('auto')">🌐 跟随</button>
        <button type="button" class="theme-opt" data-mode="light" title="强制浅色" onclick="setGwTheme('light')">☀️ 浅色</button>
        <button type="button" class="theme-opt" data-mode="dark" title="强制深色" onclick="setGwTheme('dark')">🌙 深色</button>
      </div>
    </header>

    <nav class="navbar">
      <button class="nav-item" data-view="overview" onclick="switchView('overview')">📊 总览</button>
      <button class="nav-item" data-view="users" onclick="switchView('users')">👥 用户</button>
      <span class="nav-sep" aria-hidden="true"></span>
      <button class="nav-item" data-view="napcat" onclick="switchView('napcat')">🐱 QQ 个人号</button>
      <button class="nav-item" data-view="qqofficial" onclick="switchView('qqofficial')">🤖 QQ 官方机器人</button>
      <button class="nav-item" data-view="telegram" onclick="switchView('telegram')">✈️ Telegram</button>
      <button class="nav-item" data-view="feishu" onclick="switchView('feishu')">🐦 飞书</button>
      <button class="nav-item" data-view="dingtalk" onclick="switchView('dingtalk')">💬 钉钉</button>
      <span class="nav-sep" aria-hidden="true"></span>
      <button class="nav-item" data-view="common" onclick="switchView('common')">⚙️ 通用设置</button>
    </nav>

    <!-- ============ 视图：用户管理 ============ -->
    <section id="view-users" class="view" style="display:none">
      <h2>用户管理（人格 · 权限 · 自进化档案）</h2>
      <p class="hint">
        每个发起过会话的用户自动创建专用文件夹（PROFILE.md 档案 + data/ 数据库 + skills/ 技能包）。
        普通人格的文件权限硬限制在其专用文件夹内（workspace-write 沙箱，可写根 = 会话工作目录）；
        「全局管理员」人格不受沙箱限制，可指定任意工作目录。人格切换与封禁即时生效。
      </p>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>来源</th><th>账号</th><th>昵称</th><th>人格</th><th>模型</th><th>状态</th><th>专用文件夹</th><th>最后活跃</th><th>操作</th></tr>
            </thead>
            <tbody id="users-table">
              <tr><td colspan="9"><span class="row-loading"><span class="spinner"></span>正在加载用户列表…</span></td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="card" id="user-profile-editor" style="display:none">
        <h3>自进化档案：<span id="profile-user-label"></span></h3>
        <p class="hint">PROFILE.md —— 机器人对该用户的长期认知（偏好/习惯/重要信息），每轮对话注入，机器人会持续自我更新；你也可以直接编辑。</p>
        <textarea id="profile-content" rows="16" style="width:100%;font-family:monospace;font-size:13px"></textarea>
        <div style="margin-top:var(--gw-sp-3);display:flex;gap:var(--gw-sp-2);justify-content:flex-end">
          <button class="btn btn-ghost" onclick="closeUserProfile()">取消</button>
          <button class="btn primary" onclick="saveUserProfile()">💾 保存档案</button>
        </div>
      </div>
    </section>

    <!-- ============ 视图：总览 ============ -->
    <section id="view-overview" class="view">
      <h2>平台状态（点击卡片进入对应设置页）</h2>
      <div class="grid" id="adapters-grid">
        <div class="card"><div class="empty-state"><span class="spinner"></span><span>正在读取平台状态…</span></div></div>
      </div>
      <div id="napcat-card-overview"></div>
      <h2>最近任务列表</h2>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Task ID</th><th>适配器</th><th>Chat / 用户</th><th>标题</th><th>状态</th><th>工作目录</th></tr>
            </thead>
            <tbody id="tasks-table">
              <tr><td colspan="6"><span class="row-loading"><span class="spinner"></span>正在加载任务…</span></td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="notice">
        <strong>安全提醒：</strong> Bot Gateway 远程任务继承全局权限。请务必检查各平台凭证与 <code>allowUsers</code>，仅添加信任的社交账号。
      </div>
    </section>

    <!-- ============ 视图：QQ 个人号 (NapCat + OneBot11) ============ -->
    <section id="view-napcat" class="view" style="display:none">
      <div class="statusbar" id="statusbar-napcat"><span class="row-loading"><span class="spinner"></span>正在读取状态…</span></div>

      <div id="napcat-card-full"></div>

      <div class="card" style="margin-bottom:var(--gw-sp-6)">
        <h3><span>📱 扫码登录 QQ</span></h3>
        <div id="qr-container"><div class="empty-state"><span class="spinner"></span><span>正在读取登录状态…</span></div></div>
        <div class="hint">安装并启动 NapCat 后，用手机 QQ 扫码即可登录；登录态持久化，容器重启后可用「快速登录」免扫码。</div>
      </div>

      <h2>OneBot 11 适配器设置</h2>
      <div class="grid-2">
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-ob11-enabled" /> 启用 OneBot11</label>
        </div>
        <div class="form-group">
          <label>连接模式</label>
          <select class="form-control" id="cfg-ob11-mode">
            <option value="forward-ws">正向 WebSocket (forward-ws)</option>
            <option value="reverse-ws">反向 WebSocket (reverse-ws)</option>
          </select>
        </div>
        <div class="form-group">
          <label>WS URL (正向)</label>
          <input type="text" class="form-control" id="cfg-ob11-url" placeholder="ws://127.0.0.1:3001" />
        </div>
        <div class="form-group">
          <label>监听端口 (反向)</label>
          <input type="number" class="form-control" id="cfg-ob11-listenPort" value="3002" />
        </div>
        <div class="form-group">
          <label>Access Token</label>
          <input type="text" class="form-control" id="cfg-ob11-accessToken" placeholder="无" />
        </div>
        <div class="form-group">
          <label>允许用户 (allowUsers 每行或逗号分隔)</label>
          <textarea class="form-control" id="cfg-ob11-allowUsers" placeholder="QQ号，例: 10001"></textarea>
        </div>
        <div class="form-group">
          <label>允许群组 (allowGroups 每行或逗号分隔)</label>
          <textarea class="form-control" id="cfg-ob11-allowGroups" placeholder="QQ群号，例: 88888"></textarea>
        </div>
      </div>
      <div class="hint">不知道自己的 QQ 号？先随便发条消息给机器人，未授权回复会把你的用户标识原样告诉你。<code>allowUsers</code> 留空 = 拒绝所有人。</div>

      <h2>NapCat 进程托管设置</h2>
      <div class="grid-2">
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-napcat-enabled" /> 启用 NapCat 托管</label>
        </div>
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-napcat-autoStart" /> 自动启动已安装的 NapCat</label>
        </div>
        <div class="form-group">
          <label>运行模式 (mode)</label>
          <select class="form-control" id="cfg-napcat-mode">
            <option value="wsl">wsl（推荐：Windows 内置 WSL2 直跑官方镜像，免 Docker）</option>
            <option value="docker">docker（需本机 Docker Desktop）</option>
            <option value="windows">windows（实验：自包含 Node 包）</option>
          </select>
        </div>
        <div class="form-group">
          <label>下载镜像前缀 (仅 windows 模式)</label>
          <input type="text" class="form-control" id="cfg-napcat-mirror" placeholder="例: https://ghproxy.cn/" />
        </div>
        <div class="form-group">
          <label>自定版本号 (仅 windows 模式，留空自动最新)</label>
          <input type="text" class="form-control" id="cfg-napcat-version" placeholder="例: 4.18.19" />
        </div>
        <div class="form-group">
          <label>WS 服务端口 (wsPort)</label>
          <input type="number" class="form-control" id="cfg-napcat-wsPort" value="3001" />
        </div>
        <div class="form-group">
          <label>WebUI 端口 (webuiPort)</label>
          <input type="number" class="form-control" id="cfg-napcat-webuiPort" value="6099" />
        </div>
      </div>
      <div class="hint">wsl 模式（推荐）：插件把官方 NapCat 镜像导入为 Windows 内置的 WSL2 发行版并全程托管，<strong>无需安装 Docker Desktop</strong>（首次使用需要 WSL2：管理员 PowerShell 运行 <code>wsl --install</code> 并重启）；docker 模式：需要本机 <a href="https://www.docker.com/products/docker-desktop/" target="_blank" style="color:var(--dsw-alias-state-business-primary,#38bdf8);">Docker Desktop</a>；windows 模式：实验性，缺 crypto.dll/ssl.dll 不推荐。本机已有 Docker 镜像时，wsl 模式安装会直接复用（零下载）。</div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('napcat')">💾 保存 QQ 个人号设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：QQ 官方机器人 ============ -->
    <section id="view-qqofficial" class="view" style="display:none">
      <div class="statusbar" id="statusbar-qqofficial"><span class="row-loading"><span class="spinner"></span>正在读取状态…</span></div>

      <!-- 扫码绑定卡片 -->
      <div class="card" style="margin-bottom:var(--gw-sp-6);border-color:var(--dsw-alias-button-primary-fill,#0284c7);">
        <h3><span>📱 扫码绑定机器人（添加到群）</span></h3>
        <div class="grid-2">
          <div>
            <div id="qq-bot-info" class="hint">加载机器人信息中…</div>
            <div class="hint" style="margin-top:var(--gw-sp-3);">
              <strong>使用方法：</strong><br>
              1. 用手机 QQ 扫右侧二维码（或点击下方链接）<br>
              2. 选择要添加的群（需要你是群主/管理员）<br>
              3. 在群里 @机器人 发消息即可开始使用<br><br>
              机器人未上架时，扫码可能仅对沙箱测试人员生效 —— 请在
              <a href="https://q.qq.com" target="_blank">QQ 开放平台</a> 的沙箱配置中添加你的 QQ 为测试人员。
            </div>
          </div>
          <div style="text-align:center;">
            <div class="qr-frame">
              <img id="qq-qr-img" alt="机器人分享二维码"
                   style="display:none;width:210px;height:210px;border-radius:var(--gw-r-sm);" />
              <div id="qq-qr-fallback" class="empty-state" style="width:210px;height:210px;padding:0 var(--gw-sp-3);">二维码加载中…</div>
            </div>
            <div style="margin-top:var(--gw-sp-3);">
              <a id="qq-qr-link" href="#" target="_blank" rel="noopener" style="font-size:13px;display:none;">在手机上打开分享链接 ↗</a>
            </div>
          </div>
        </div>
      </div>

      <h2>QQ 官方机器人 (q.qq.com)</h2>
      <div class="grid-2">
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-qqofficial-enabled" /> 启用 QQ 官方机器人</label>
        </div>
        <div class="form-group">
          <label>App ID</label>
          <input type="text" class="form-control" id="cfg-qqofficial-appId" placeholder="例: 1904403522" />
        </div>
        <div class="form-group">
          <label>Client Secret (AppSecret)</label>
          <input type="password" class="form-control" id="cfg-qqofficial-clientSecret" />
        </div>
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-qqofficial-sandbox" /> 启用沙箱环境（机器人未上线时测试用）</label>
        </div>
        <div class="form-group">
          <label>允许用户 (allowUsers)</label>
          <textarea class="form-control" id="cfg-qqofficial-allowUsers" placeholder="OpenID，每行一个"></textarea>
        </div>
      </div>
      <div class="hint">
        在 <a href="https://q.qq.com" target="_blank" style="color:var(--dsw-alias-state-business-primary,#38bdf8);">q.qq.com</a> 创建机器人获取 AppID/Secret。官方机器人无需扫码 —— 填好凭证保存即自动连网关。<br>
        平台限制：被动回复（收到消息 5 分钟内、最多 5 条），网关已自动处理；群里使用需开启「机器人可以被@」。<br>
        allowUsers 填 OpenID：先给机器人发条消息，未授权回复会显示你的标识，复制回来填上即可。
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('qqofficial')">💾 保存 QQ 官方机器人设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：Telegram ============ -->
    <section id="view-telegram" class="view" style="display:none">
      <div class="statusbar" id="statusbar-telegram"><span class="row-loading"><span class="spinner"></span>正在读取状态…</span></div>

      <h2>Telegram Bot</h2>
      <div class="grid-2">
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-tg-enabled" /> 启用 Telegram</label>
        </div>
        <div class="form-group">
          <label>Bot Token</label>
          <input type="password" class="form-control" id="cfg-tg-token" placeholder="123456:ABC-DEF..." />
        </div>
        <div class="form-group">
          <label>API Base</label>
          <input type="text" class="form-control" id="cfg-tg-apiBase" value="https://api.telegram.org" />
        </div>
        <div class="form-group">
          <label>允许用户 (allowUsers)</label>
          <textarea class="form-control" id="cfg-tg-allowUsers" placeholder="User ID，每行一个"></textarea>
        </div>
      </div>
      <div class="hint">
        在 Telegram 找 <code>@BotFather</code> 发 <code>/newbot</code> 创建机器人拿 Token。<br>
        allowUsers 填你的数字 user id（给 <code>@userinfobot</code> 发消息可查）。大陆网络可设 API Base 指向自建反代。
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('telegram')">💾 保存 Telegram 设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：飞书 ============ -->
    <section id="view-feishu" class="view" style="display:none">
      <div class="statusbar" id="statusbar-feishu"><span class="row-loading"><span class="spinner"></span>正在读取状态…</span></div>

      <h2>飞书 (Feishu) 长连接机器人</h2>
      <div class="grid-2">
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-fs-enabled" /> 启用飞书长连接</label>
        </div>
        <div class="form-group">
          <label>App ID</label>
          <input type="text" class="form-control" id="cfg-fs-appId" placeholder="cli_xxx" />
        </div>
        <div class="form-group">
          <label>App Secret</label>
          <input type="password" class="form-control" id="cfg-fs-appSecret" />
        </div>
        <div class="form-group">
          <label>允许用户 (allowUsers)</label>
          <textarea class="form-control" id="cfg-fs-allowUsers" placeholder="Open ID，每行一个"></textarea>
        </div>
      </div>
      <div class="hint">
        在 <a href="https://open.feishu.cn" target="_blank" style="color:var(--dsw-alias-state-business-primary,#38bdf8);">open.feishu.cn</a> 创建企业自建应用。
        事件与回调 → 选择「使用长连接接收事件」，订阅 <code>im.message.receive_v1</code>，权限开 <code>im:message</code>、<code>im:message:send_as_bot</code>。
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('feishu')">💾 保存飞书设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：钉钉 ============ -->
    <section id="view-dingtalk" class="view" style="display:none">
      <div class="statusbar" id="statusbar-dingtalk"><span class="row-loading"><span class="spinner"></span>正在读取状态…</span></div>

      <h2>钉钉 (DingTalk) Stream 机器人</h2>
      <div class="grid-2">
        <div class="form-group">
          <label class="checkbox-label"><input type="checkbox" id="cfg-dt-enabled" /> 启用钉钉 Stream</label>
        </div>
        <div class="form-group">
          <label>Client ID (AppKey)</label>
          <input type="text" class="form-control" id="cfg-dt-clientId" />
        </div>
        <div class="form-group">
          <label>Client Secret (AppSecret)</label>
          <input type="password" class="form-control" id="cfg-dt-clientSecret" />
        </div>
        <div class="form-group">
          <label>允许用户 (allowUsers)</label>
          <textarea class="form-control" id="cfg-dt-allowUsers" placeholder="Staff ID，每行一个"></textarea>
        </div>
      </div>
      <div class="hint">
        在 <a href="https://open-dev.dingtalk.com" target="_blank" style="color:var(--dsw-alias-state-business-primary,#38bdf8);">open-dev.dingtalk.com</a> 创建应用 + 机器人。
        消息接收模式选 <strong>Stream 模式</strong>，无需公网 IP。
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('dingtalk')">💾 保存钉钉设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：通用设置 ============ -->
    <section id="view-common" class="view" style="display:none">
      <h2>网关通用与 AI Agent 设置</h2>
      <div class="grid-2">
        <div class="form-group" style="grid-column: 1 / -1">
          <label>执行模型（机器人默认模型，留空跟随系统默认）</label>
          <div id="cfg-model-box"><select class="form-control" id="cfg-model"><option value="">跟随系统默认</option></select></div>
          <div class="hint">所有未单独指定模型的远程用户都走它；选项来自当前已接入的模型源（实时列出），直接下拉选择即可，不用手填。</div>
        </div>
        <div class="form-group">
          <label>Agent Preset 预设名称</label>
          <input type="text" class="form-control" id="cfg-agentPreset" placeholder="留空使用默认" />
        </div>
        <div class="form-group">
          <label>新用户默认人格（users.defaultPersona）</label>
          <select class="form-control" id="cfg-users-defaultPersona">
            <option value="allround">🛠️ 全能助手（默认，限制在专用文件夹）</option>
            <option value="jubensha">🎭 剧本杀主持人</option>
            <option value="minigame">🎮 小游戏</option>
            <option value="companion">💌 伴侣</option>
            <option value="life">📅 生活助手</option>
            <option value="admin">👑 全局管理员（无沙箱，慎选）</option>
          </select>
        </div>
        <div class="form-group" style="grid-column: 1 / -1">
          <label>用户默认模型（users.defaultModel）</label>
          <div id="users-defaultModel-box"><select class="form-control" id="cfg-users-defaultModel"><option value="">跟随任务模型</option></select></div>
          <div class="hint">远程用户的模型选择链：<b>用户专属模型（用户页设置）→ 这里 → 任务模型（上方两项）→ 系统默认</b>；选项来自当前已接入的模型源，实时列出。</div>
        </div>
        <div class="form-group" style="grid-column: 1 / -1">
          <label>整理模型（consolidationModel，留空跟随机器人默认）</label>
          <div id="cfg-cmodel-box"><select class="form-control" id="cfg-cmodel"><option value="">跟随机器人默认</option></select></div>
          <div class="hint">记忆整理是机械活（读文件/重组/写回），可指到便宜模型跑，不影响对话质量。</div>
        </div>
        <div class="form-group" style="grid-column: 1 / -1">
          <label>全局规则（globalRules，注入会话首轮，优先级最高）</label>
          <textarea class="form-control" id="cfg-globalRules" rows="4" placeholder="例：回复默认用中文；重要结论先给结果再给原因；不要输出内部路径。"></textarea>
          <div class="hint">对所有用户、所有人格生效；超过 2000 字符截断。适合统一回复风格与安全规范。</div>
        </div>
        <div class="form-group">
          <label>多媒体入库（media.enabled）</label>
          <label class="switch"><input type="checkbox" id="cfg-media-enabled" /> 抓取用户发来的图片/文档/语音/视频进其工作区</label>
          <div class="hint">落盘 data/media/YYYY-MM/ 并追加 data/media/index.jsonl 索引；机器人用 read_image 看图、read 读文档、grep 索引找历史。关闭后多媒体消息只当文字处理。</div>
        </div>
        <div class="form-group">
          <label>单文件上限 MB（media.maxBytes）</label>
          <input type="number" class="form-control" id="cfg-media-maxMB" min="1" max="500" step="1" />
          <div class="hint">超限不落盘，只在给机器人的说明里记一条「未入库（超过上限）」。</div>
        </div>
        <div class="form-group">
          <label>单条消息附件上限（media.maxPerMessage）</label>
          <input type="number" class="form-control" id="cfg-media-maxPerMessage" min="1" max="50" step="1" />
        </div>
        <div class="form-group">
          <label>媒体保留天数（media.retentionDays，0 = 永久）</label>
          <input type="number" class="form-control" id="cfg-media-retentionDays" min="0" max="3650" step="1" />
          <div class="hint">&gt;0 时每小时最多清扫一次超期文件；索引记录保留（可追溯"曾收到过什么"）。</div>
        </div>        <div class="form-group">
          <label>粘性会话轮换阈值（users.sessionRotateTurns，0 = 关闭）</label>
          <input type="number" class="form-control" id="cfg-users-sessionRotateTurns" min="0" max="2000" step="8" />
          <div class="hint">同一用户会话累计 N 回合后，在记忆沉淀完成时静默换新会话（换前旧会话把对话摘要写入 data/logbook.md（对话日志），上下文由 PROFILE/soul 记忆层重新锚定，旧会话日志封存磁盘 —— 防成年累月单会话无限膨胀。建议 8 的倍数（默认 64）。</div>
        </div>
        <div class="form-group" style="grid-column: 1 / -1">
          <label>用户数据根目录（users.dataRoot，留空使用默认）</label>
          <input type="text" class="form-control" id="cfg-users-dataRoot" placeholder="例: D:\bot-users —— 所有用户的 PROFILE.md / soul / data / skills 存放根目录；修改保存后旧目录数据会自动拷贝过来（原目录保留为备份）" />
        </div>
        <div class="form-group">
          <label>文本分块长度 (replyChunkChars)</label>
          <input type="number" class="form-control" id="cfg-replyChunkChars" value="1800" />
        </div>
        <div class="form-group">
          <label>进度通知间隔 ms (progressIntervalMs)</label>
          <input type="number" class="form-control" id="cfg-progressIntervalMs" value="180000" />
        </div>
        <div class="form-group">
          <label class="checkbox-label" style="margin-top:24px;">
            <input type="checkbox" id="cfg-turnStartNotify" /> 开启回合启动通知
          </label>
        </div>
      </div>
      <div class="hint">任务运行时每 <code>progressIntervalMs</code> 毫秒自动推送一条进度；回复超过 <code>replyChunkChars</code> 字符自动分块发送。</div>

      <h2>🖥️ 桌面截图监控（desktopWatch）</h2>
      <div class="grid-2">
        <div class="form-group">
          <label>启用桌面监控（desktopWatch.enabled）</label>
          <label class="switch"><input type="checkbox" id="cfg-dw-enabled" /> 开启后定时捕获全部显示器并主动推送截图</label>
          <div class="hint">用 Electron desktopCapturer 捕获（非 Windows 原生截图工具）；定时推送走 NapCat 个人号通道（QQ 官方协议不允许主动推送）。QQ 官方用户可在被动窗口内发 <code>/桌面</code> 按需要一张。</div>
        </div>
        <div class="form-group">
          <label>模式A：定时自动推送（desktopWatch.autoPush）</label>
          <label class="switch"><input type="checkbox" id="cfg-dw-autoPush" /> 开启后按间隔秒自动推送截图给推送目标（关闭后只捕获不推送，/桌面 手动要图仍可用）</label>
        </div>
        <div class="form-group">
          <label>模式B：手动命令触发（desktopWatch.manualCommand）</label>
          <label class="switch"><input type="checkbox" id="cfg-dw-manualCommand" /> 允许 QQ 用户发 /桌面 命令随时要一张截图</label>
        </div>
        <div class="form-group">
          <label>捕获间隔秒（desktopWatch.intervalSec，最小 5）</label>
          <input type="number" class="form-control" id="cfg-dw-intervalSec" min="5" max="3600" step="1" value="60" />
          <div class="hint">默认 60 秒一张；捕获与推送解耦，推送失败会自动补发（15 秒重试，最多 5 次），一张不丢。</div>
        </div>
        <div class="form-group">
          <label>滚动保留张数（desktopWatch.keepLast）</label>
          <input type="number" class="form-control" id="cfg-dw-keepLast" min="5" max="2000" step="1" value="60" />
          <div class="hint">截图存 <code>bot-gateway/screen-shots/</code>，只保留最近 N 张（默认 60），超自动清理。</div>
        </div>
        <div class="form-group" style="grid-column: 1 / -1">
          <label>推送目标账号（desktopWatch.pushTo，QQ 号，逗号或换行分隔；留空 = 推给 QQ 个人号 allowUsers 全部用户）</label>
          <textarea class="form-control" id="cfg-dw-pushTo" rows="2" placeholder="例：10001&#10;或多个：10001, 10002"></textarea>
          <div class="hint">截图会以图片消息私聊推给这些 QQ 号。留空时跟随「QQ 个人号」设置的 allowUsers 名单。</div>
        </div>
        <div class="form-group">
          <label>免打扰时段（desktopWatch.dnd.enabled）</label>
          <label class="switch"><input type="checkbox" id="cfg-dw-dndEnabled" /> 时段内不自动推送截图（截图照拍、滚动保留，/桌面 手动要图不受限）</label>
          <div class="hint">适合夜间：免打扰期间的新截图只存档，时段结束后也不会积压补发 —— 整段静默。</div>
        </div>
        <div class="form-group">
          <label>免打扰起止（desktopWatch.dnd.start / end，HH:mm，可跨零点）</label>
          <div style="display:flex; gap:8px; align-items:center;">
            <input type="time" class="form-control" id="cfg-dw-dndStart" value="23:00" />
            <span>→</span>
            <input type="time" class="form-control" id="cfg-dw-dndEnd" value="08:00" />
          </div>
          <div class="hint">如 23:00 → 08:00 表示每晚 23 点到次日 8 点静默；起止相同视为关闭。</div>
        </div>
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('common')">💾 保存通用设置（热生效）</button>
      </div>

      <div class="notice">
        <strong>安全提醒：</strong> 远程任务继承 DSH 宿主全部权限（当前为完整读写）。各平台 <code>allowUsers</code> 是唯一闸门 —— 只添加自己的账号。
        看板仅监听本机回环 127.0.0.1，外网无法访问。
      </div>
    </section>
  </div>

  <script src="/bot-gateway/app.js?v=${version}-${APP_JS_CACHE_V}"></script>
</body>
</html>`;
}
