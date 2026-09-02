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
import { createLogger } from './util.js?v=19';
import { qrPng } from './qrcode.js?v=19';

// 服务端缓存数据
let napcatStatusCache = { data: null, expiresAt: 0 };
let qrUrlCache = { data: null, expiresAt: 0 };
let qqBotInfoCache = { data: null, expiresAt: 0 };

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

  // 2. Host 端口校验
  const hostHeader = req.headers.host || '';
  const localPort = req.socket.localPort;
  if (localPort) {
    const hostPortMatch = hostHeader.match(/:(\d+)$/);
    const hostPort = hostPortMatch ? Number(hostPortMatch[1]) : (req.socket.encrypted ? 443 : 80);
    if (hostPort !== localPort) {
      return { ok: false, status: 403, message: `Forbidden: Host port mismatch (expected ${localPort})` };
    }
  }

  // 3. CSRF 防护 (仅 POST 请求)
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

/**
 * 读取 HTTP 请求 Body JSON
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => body += chunk);
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error(`JSON 格式非法: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 读取前端应用脚本（webui-app.js）。每次从磁盘读取，便于无版本 bump 时热更；
 * 本地小文件，性能无影响。
 */
function readWebuiAppJs() {
  try {
    return readFileSync(fileURLToPath(new URL('./webui-app.js', import.meta.url)), 'utf8');
  } catch (e) {
    return `console.error('app.js 加载失败: ${String(e.message).replace(/'/g, "\\'")}');`;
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
          if (typeof reconfigure === 'function') {
            await reconfigure(body);
          } else if (settingsStore) {
            await settingsStore.save(body);
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          log.error('保存设置失败:', e);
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
        const result = await napcatClient.GetQQLoginQrcode().catch((e) => ({ error: e.message }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
        return;
      }

      // 10. POST /bot-gateway/api/quick-login -> 触发快速登录
      if (pathname === '/bot-gateway/api/quick-login' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const uin = body.uin;
          const napcatClient = getNapcatClient();
          if (!uin || !napcatClient) throw new Error('缺少 uin 参数或 NapCat 未配置');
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
  const config = gateway ? gateway.getSanitizedConfig() : {};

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
        // 新版 NapCat 的 CheckLoginStatus 不返回 uin —— 从快速登录列表补齐已登录账号
        if (status.isLogin && !napcatInfo.uin) {
          const quickList = await napcatClient.GetQuickLoginList().catch(() => []);
          napcatInfo.uin = Array.isArray(quickList) && quickList[0]?.uin ? quickList[0].uin : '';
        }

        if (!status.isLogin) {
          napcatInfo.quickLoginList = await napcatClient.GetQuickLoginList().catch(() => []);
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
    pluginVersion: gateway?.version || 'unknown',
    adapters,
    napcat: napcatInfo,
    napcatProc: napcatProcStatus,
    tasks,
    config,
    now,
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
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 0 0 40px 0; }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 24px; }
    h1 { font-size: 22px; margin: 0; color: #38bdf8; display: flex; align-items: center; gap: 10px; }
    .subtitle { color: #94a3b8; font-size: 13px; margin-top: 6px; }
    .badge { background: #0284c7; color: #fff; padding: 2px 8px; border-radius: 4px; font-size: 12px; }
    .navbar { display: flex; gap: 4px; margin-top: 18px; border-bottom: 1px solid #334155; flex-wrap: wrap; }
    .nav-item { padding: 10px 16px; cursor: pointer; font-size: 14px; color: #94a3b8; border: none; background: none; border-bottom: 2px solid transparent; margin-bottom: -1px; }
    .nav-item:hover { color: #e2e8f0; }
    .nav-item.active { color: #38bdf8; border-bottom-color: #38bdf8; font-weight: 600; }
    h2 { font-size: 17px; margin: 20px 0 12px 0; color: #e2e8f0; border-bottom: 1px solid #334155; padding-bottom: 6px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; margin-bottom: 24px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 16px; }
    .card h3 { margin: 0 0 12px 0; font-size: 15px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .overview-card { cursor: pointer; transition: border-color .15s; }
    .overview-card:hover { border-color: #38bdf8; }
    .ov-detail { font-size: 13px; color: #94a3b8; min-height: 18px; }
    .ov-sub { font-size: 12px; color: #64748b; margin-top: 4px; }
    .ov-link { font-size: 12px; color: #38bdf8; margin-top: 10px; }
    .status-dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
    .dot-connected { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
    .dot-starting { background: #eab308; }
    .dot-reconnecting { background: #f97316; }
    .dot-error { background: #ef4444; }
    .dot-disabled { background: #64748b; }
    .dot-waiting-login { background: #a855f7; }
    .statusbar { display: flex; align-items: center; gap: 10px; background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 10px 16px; margin-bottom: 20px; font-size: 14px; flex-wrap: wrap; }
    .sb-detail { color: #94a3b8; font-size: 13px; }
    .sb-ok { color: #22c55e; }
    .sb-warn { color: #a855f7; }
    .muted { color: #64748b; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
    th, td { text-align: left; padding: 10px; border-bottom: 1px solid #334155; }
    th { color: #94a3b8; font-weight: 600; background: #0f172a; }
    tr:hover { background: #334155; }
    .qr-box { margin-top: 12px; text-align: center; background: #0f172a; padding: 12px; border-radius: 6px; }
    .qr-img { width: 160px; height: 160px; border: 2px solid #38bdf8; border-radius: 4px; }
    .btn { background: #0284c7; color: #fff; border: none; padding: 6px 14px; border-radius: 4px; cursor: pointer; font-size: 13px; font-weight: 500; }
    .btn:hover { background: #0369a1; }
    .btn-danger { background: #dc2626; }
    .btn-danger:hover { background: #b91c1c; }
    .btn-save { padding: 10px 24px; font-size: 15px; }
    .save-bar { margin-top: 16px; text-align: right; }
    .notice { background: #1e293b; border-left: 4px solid #38bdf8; padding: 12px; margin-top: 24px; font-size: 13px; color: #94a3b8; }
    .progress-bar-bg { background: #334155; border-radius: 4px; height: 12px; width: 100%; overflow: hidden; margin-top: 8px; }
    .progress-bar-fill { background: #38bdf8; height: 100%; width: 0%; transition: width 0.3s; }
    .form-group { margin-bottom: 12px; }
    .form-group label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 4px; }
    .form-control { width: 100%; box-sizing: border-box; background: #0f172a; border: 1px solid #334155; color: #f8fafc; padding: 8px; border-radius: 4px; font-size: 13px; }
    .form-control:focus { outline: none; border-color: #38bdf8; }
    textarea.form-control { resize: vertical; min-height: 50px; }
    .checkbox-label { display: flex; align-items: center; gap: 8px; font-size: 14px; cursor: pointer; }
    .hint { font-size: 12px; color: #94a3b8; margin-top: 8px; line-height: 1.6; }
    .hint code { background: #0f172a; padding: 1px 5px; border-radius: 3px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>DSH Bot Gateway <span class="badge" id="version-tag">v${version}</span></h1>
    <div class="subtitle">IM 跨平台接入 · 每个平台独立设置页 · 保存即热生效</div>

    <nav class="navbar">
      <button class="nav-item" data-view="overview" onclick="switchView('overview')">📊 总览</button>
      <button class="nav-item" data-view="napcat" onclick="switchView('napcat')">🐱 QQ 个人号</button>
      <button class="nav-item" data-view="qqofficial" onclick="switchView('qqofficial')">🤖 QQ 官方机器人</button>
      <button class="nav-item" data-view="telegram" onclick="switchView('telegram')">✈️ Telegram</button>
      <button class="nav-item" data-view="feishu" onclick="switchView('feishu')">🐦 飞书</button>
      <button class="nav-item" data-view="dingtalk" onclick="switchView('dingtalk')">💬 钉钉</button>
      <button class="nav-item" data-view="common" onclick="switchView('common')">⚙️ 通用设置</button>
    </nav>

    <!-- ============ 视图：总览 ============ -->
    <section id="view-overview" class="view">
      <h2>平台状态（点击卡片进入对应设置页）</h2>
      <div class="grid" id="adapters-grid">
        <div class="card">加载中...</div>
      </div>
      <div id="napcat-card-overview"></div>
      <h2>最近任务列表</h2>
      <div class="card">
        <table>
          <thead>
            <tr><th>Task ID</th><th>适配器</th><th>Chat / 用户</th><th>标题</th><th>状态</th><th>工作目录</th></tr>
          </thead>
          <tbody id="tasks-table">
            <tr><td colspan="6">暂无任务</td></tr>
          </tbody>
        </table>
      </div>
      <div class="notice">
        <strong>安全提醒：</strong> Bot Gateway 远程任务继承全局权限。请务必检查各平台凭证与 <code>allowUsers</code>，仅添加信任的社交账号。
      </div>
    </section>

    <!-- ============ 视图：QQ 个人号 (NapCat + OneBot11) ============ -->
    <section id="view-napcat" class="view" style="display:none">
      <div class="statusbar" id="statusbar-napcat"><span class="muted">加载中…</span></div>

      <div id="napcat-card-full"></div>

      <div class="card" style="margin-bottom:20px">
        <h3><span>📱 扫码登录 QQ</span></h3>
        <div id="qr-container"><div class="muted">加载中…</div></div>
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
      <div class="hint">wsl 模式（推荐）：插件把官方 NapCat 镜像导入为 Windows 内置的 WSL2 发行版并全程托管，<strong>无需安装 Docker Desktop</strong>（首次使用需要 WSL2：管理员 PowerShell 运行 <code>wsl --install</code> 并重启）；docker 模式：需要本机 <a href="https://www.docker.com/products/docker-desktop/" target="_blank" style="color:#38bdf8;">Docker Desktop</a>；windows 模式：实验性，缺 crypto.dll/ssl.dll 不推荐。本机已有 Docker 镜像时，wsl 模式安装会直接复用（零下载）。</div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('napcat')">💾 保存 QQ 个人号设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：QQ 官方机器人 ============ -->
    <section id="view-qqofficial" class="view" style="display:none">
      <div class="statusbar" id="statusbar-qqofficial"><span class="muted">加载中…</span></div>

      <!-- 扫码绑定卡片 -->
      <div class="card" style="margin-bottom:20px;border-color:#0284c7;">
        <h3><span>📱 扫码绑定机器人（添加到群）</span></h3>
        <div class="grid-2">
          <div>
            <div id="qq-bot-info" class="hint">加载机器人信息中…</div>
            <div class="hint" style="margin-top:12px;">
              <strong>使用方法：</strong><br>
              1. 用手机 QQ 扫右侧二维码（或点击下方链接）<br>
              2. 选择要添加的群（需要你是群主/管理员）<br>
              3. 在群里 @机器人 发消息即可开始使用<br><br>
              机器人未上架时，扫码可能仅对沙箱测试人员生效 —— 请在
              <a href="https://q.qq.com" target="_blank" style="color:#38bdf8;">QQ 开放平台</a> 的沙箱配置中添加你的 QQ 为测试人员。
            </div>
          </div>
          <div style="text-align:center;">
            <img id="qq-qr-img" alt="机器人分享二维码"
                 style="width:210px;height:210px;border:1px solid #334155;border-radius:6px;background:#fff;display:none;" />
            <div id="qq-qr-fallback" class="muted" style="padding:60px 0;">二维码加载中…</div>
            <div style="margin-top:10px;">
              <a id="qq-qr-link" href="#" target="_blank" rel="noopener" style="color:#38bdf8;font-size:13px;display:none;">在手机上打开分享链接 ↗</a>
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
        在 <a href="https://q.qq.com" target="_blank" style="color:#38bdf8;">q.qq.com</a> 创建机器人获取 AppID/Secret。官方机器人无需扫码 —— 填好凭证保存即自动连网关。<br>
        平台限制：被动回复（收到消息 5 分钟内、最多 5 条），网关已自动处理；群里使用需开启「机器人可以被@」。<br>
        allowUsers 填 OpenID：先给机器人发条消息，未授权回复会显示你的标识，复制回来填上即可。
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('qqofficial')">💾 保存 QQ 官方机器人设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：Telegram ============ -->
    <section id="view-telegram" class="view" style="display:none">
      <div class="statusbar" id="statusbar-telegram"><span class="muted">加载中…</span></div>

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
      <div class="statusbar" id="statusbar-feishu"><span class="muted">加载中…</span></div>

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
        在 <a href="https://open.feishu.cn" target="_blank" style="color:#38bdf8;">open.feishu.cn</a> 创建企业自建应用。
        事件与回调 → 选择「使用长连接接收事件」，订阅 <code>im.message.receive_v1</code>，权限开 <code>im:message</code>、<code>im:message:send_as_bot</code>。
      </div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('feishu')">💾 保存飞书设置（热生效）</button>
      </div>
    </section>

    <!-- ============ 视图：钉钉 ============ -->
    <section id="view-dingtalk" class="view" style="display:none">
      <div class="statusbar" id="statusbar-dingtalk"><span class="muted">加载中…</span></div>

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
        在 <a href="https://open-dev.dingtalk.com" target="_blank" style="color:#38bdf8;">open-dev.dingtalk.com</a> 创建应用 + 机器人。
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
        <div class="form-group">
          <label>Model Provider (留空跟随系统)</label>
          <input type="text" class="form-control" id="cfg-model-provider" placeholder="例: agentrouter" />
        </div>
        <div class="form-group">
          <label>Model ID (留空跟随系统)</label>
          <input type="text" class="form-control" id="cfg-model-name" placeholder="例: glm-5.3" />
        </div>
        <div class="form-group">
          <label>Agent Preset 预设名称</label>
          <input type="text" class="form-control" id="cfg-agentPreset" placeholder="留空使用默认" />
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
          <label class="checkbox-label" style="margin-top:26px;">
            <input type="checkbox" id="cfg-turnStartNotify" /> 开启回合启动通知
          </label>
        </div>
      </div>
      <div class="hint">任务运行时每 <code>progressIntervalMs</code> 毫秒自动推送一条进度；回复超过 <code>replyChunkChars</code> 字符自动分块发送。</div>

      <div class="save-bar">
        <button type="button" class="btn btn-save" onclick="saveView('common')">💾 保存通用设置（热生效）</button>
      </div>

      <div class="notice">
        <strong>安全提醒：</strong> 远程任务继承 DSH 宿主全部权限（当前为完整读写）。各平台 <code>allowUsers</code> 是唯一闸门 —— 只添加自己的账号。
        看板仅监听本机回环 127.0.0.1，外网无法访问。
      </div>
    </section>
  </div>

  <script src="/bot-gateway/app.js?v=${version}"></script>
</body>
</html>`;
}
