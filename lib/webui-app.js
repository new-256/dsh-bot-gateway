/**
 * @file lib/webui-app.js
 * @description Bot Gateway 看板前端应用（独立脚本文件，规避模板字符串嵌套转义问题）。
 *              按平台拆分为独立设置页：总览 / QQ 个人号(NapCat) / QQ 官方 / Telegram / 飞书 / 钉钉 / 通用。
 *              hash 路由切换视图；各平台独立保存（服务端深合并部分配置，热生效）。
 */
(function () {
  'use strict';

  var VIEWS = ['overview', 'napcat', 'qqofficial', 'telegram', 'feishu', 'dingtalk', 'common'];
  var VIEW_META = {
    overview: { title: '总览', icon: '📊' },
    napcat: { title: 'QQ 个人号', icon: '🐱' },
    qqofficial: { title: 'QQ 官方机器人', icon: '🤖' },
    telegram: { title: 'Telegram', icon: '✈️' },
    feishu: { title: '飞书', icon: '🐦' },
    dingtalk: { title: '钉钉', icon: '💬' },
    common: { title: '通用设置', icon: '⚙️' }
  };
  // 平台视图 -> 适配器 kind（用于各页顶部状态条）
  var VIEW_ADAPTER = {
    napcat: 'onebot11',
    qqofficial: 'qqofficial',
    telegram: 'telegram',
    feishu: 'feishu',
    dingtalk: 'dingtalk'
  };

  var lastSignature = '';
  var isFormPopulated = false;
  var currentView = 'overview';

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function stateDotClass(state) {
    var map = {
      connected: 'dot-connected',
      starting: 'dot-starting',
      reconnecting: 'dot-reconnecting',
      error: 'dot-error',
      disabled: 'dot-disabled',
      'waiting-login': 'dot-waiting-login'
    };
    return map[state] || 'dot-disabled';
  }

  // ---------- 路由 ----------
  function switchView(name) {
    if (VIEWS.indexOf(name) < 0) name = 'overview';
    currentView = name;
    if (('#/' + name) !== location.hash) {
      try { history.replaceState(null, '', '#' + '/' + name); } catch (e) { /* ignore */ }
    }
    VIEWS.forEach(function (v) {
      var el = $('view-' + v);
      if (el) el.style.display = (v === name) ? '' : 'none';
    });
    var navItems = document.querySelectorAll('.nav-item');
    for (var i = 0; i < navItems.length; i++) {
      var el2 = navItems[i];
      if (el2.getAttribute('data-view') === name) el2.classList.add('active');
      else el2.classList.remove('active');
    }
    // 进入视图即刷新（避免轮询间隔内的旧数据）
    updateDashboard();
    if (name === 'qqofficial' && window.refreshQqBotInfo) window.refreshQqBotInfo();
  }

  window.addEventListener('hashchange', function () {
    var name = (location.hash || '').replace('#/', '').replace('#', '');
    if (name && name !== currentView) switchView(name);
  });

  // 暴露给 onclick 的全局函数
  window.switchView = switchView;

  // ---------- 数据拉取与渲染 ----------
  function updateDashboard() {
    fetch('/bot-gateway/api/status').then(function (res) { return res.json(); }).then(function (data) {
      if (data.pluginVersion) {
        var vt = $('version-tag');
        if (vt) vt.textContent = 'v' + data.pluginVersion;
      }

      var signature = JSON.stringify(data.adapters) + JSON.stringify(data.napcat) + JSON.stringify(data.napcatProc);
      if (signature !== lastSignature) {
        lastSignature = signature;
        renderOverviewCards(data);
        renderNapCatCard(data.napcatProc);
        renderQrBox(data);
      }
      renderViewStatusBars(data);
      renderTasks(data.tasks);

      if (!isFormPopulated) fetchSettings();
    }).catch(function (e) {
      console.error('更新看板失败:', e);
    });
  }

  // 总览页：各平台紧凑状态卡
  function renderOverviewCards(data) {
    var grid = $('adapters-grid');
    if (!grid) return;
    var html = '';
    (data.adapters || []).forEach(function (a) {
      var viewName = null;
      for (var vn in VIEW_ADAPTER) {
        if (VIEW_ADAPTER[vn] === a.kind) { viewName = vn; break; }
      }
      html += '<div class="card overview-card" onclick="switchView(\'' + (viewName || 'overview') + '\')">'
        + '<h3><span>' + esc(a.kind.toUpperCase()) + '</span>'
        + '<span><span class="status-dot ' + stateDotClass(a.state) + '"></span>' + esc(a.state) + '</span></h3>'
        + '<div class="ov-detail">' + esc(a.detail || '') + '</div>'
        + (a.selfId ? '<div class="ov-sub">Bot ID: ' + esc(a.selfId) + '</div>' : '')
        + '<div class="ov-link">设置与管理 →</div>'
        + '</div>';
    });
    grid.innerHTML = html;
  }

  // 各平台视图顶部的状态条
  function renderViewStatusBars(data) {
    for (var vn in VIEW_ADAPTER) {
      var bar = $('statusbar-' + vn);
      if (!bar) continue;
      var kind = VIEW_ADAPTER[vn];
      var a = null;
      (data.adapters || []).forEach(function (x) { if (x.kind === kind) a = x; });
      if (!a) continue;
      var html = '<span class="status-dot ' + stateDotClass(a.state) + '"></span>'
        + '<strong>' + esc(a.state) + '</strong>'
        + (a.detail ? '<span class="sb-detail">' + esc(a.detail) + '</span>' : '');
      // QQ 个人号视图附加登录态
      if (vn === 'napcat' && data.napcat && data.napcat.configured) {
        html += data.napcat.isLogin
          ? '<span class="sb-ok">✅ 已登录 (QQ: ' + esc(data.napcat.uin || '') + ')</span>'
          : '<span class="sb-warn">⏳ 等待扫码登录</span>';
      }
      bar.innerHTML = html;
    }
  }

  // NapCat 进程托管卡片（总览 + napcat 视图共用渲染，输出到两个容器）
  function renderNapCatCard(proc) {
    var html = buildNapCatCardHtml(proc);
    ['napcat-card-overview', 'napcat-card-full'].forEach(function (id) {
      var el = $(id);
      if (el) el.innerHTML = html;
    });
  }

  function buildNapCatCardHtml(proc) {
    if (!proc) return '';
    var isWsl = proc.mode === 'wsl';
    var isDocker = proc.mode === 'docker';
    var containerized = isWsl || isDocker;
    var runtimeName = isWsl ? 'WSL 发行版' : isDocker ? '容器' : '进程';

    var btnHtml = '';
    if (!proc.installed) {
      btnHtml = isWsl
        ? '<button class="btn" onclick="installNapCat()">🚀 一键安装 NapCat (WSL2 内置运行，免 Docker)</button>'
        : isDocker
          ? '<button class="btn" onclick="installNapCat()">🚀 一键安装 NapCat (Docker 官方镜像)</button>'
          : '<button class="btn" onclick="installNapCat()">🚀 一键安装 NapCat (自包含 Node+QQNT)</button>';
    } else if (proc.running) {
      btnHtml = containerized
        ? '<button class="btn btn-danger" onclick="stopNapCat()">🛑 停止 NapCat ' + runtimeName + '</button>'
        : '<button class="btn btn-danger" onclick="stopNapCat()">🛑 停止 NapCat 进程 (PID: ' + esc(proc.pid) + ')</button>';
    } else {
      btnHtml = containerized
        ? '<button class="btn" onclick="startNapCat()">▶️ 启动 NapCat ' + runtimeName + '</button>'
        : '<button class="btn" onclick="startNapCat()">▶️ 启动 NapCat 进程</button>';
    }

    var progressHtml = '';
    if (proc.installing || (proc.progress && proc.progress.phase !== 'idle')) {
      var p = proc.progress || { phase: '...', bytes: 0, total: 0, layers: { done: 0, total: 0 } };
      var percent = 0;
      var detail = '';
      if (containerized && p.layers && p.layers.total > 0) {
        percent = Math.min(100, Math.floor((p.layers.done / p.layers.total) * 100));
        detail = '（镜像分层 ' + p.layers.done + '/' + p.layers.total + '）';
      } else if (p.total > 0) {
        percent = Math.min(100, Math.floor((p.bytes / p.total) * 100));
        detail = '（' + (p.bytes / 1048576).toFixed(1) + 'MB / ' + (p.total / 1048576).toFixed(1) + 'MB - ' + percent + '%）';
      } else if (p.bytes > 0) {
        detail = '（已导出 ' + (p.bytes / 1048576).toFixed(1) + 'MB）';
      }
      var phaseText = {
        resolving: '准备环境',
        downloading: isWsl ? '准备镜像 rootfs' : isDocker ? '拉取 Docker 镜像' : '下载安装包',
        extracting: isWsl ? '导入 WSL 发行版' : '解压中',
        configuring: '生成配置',
        done: '完成',
        idle: ''
      }[p.phase] || p.phase;
      progressHtml = '<div style="margin-top:12px;font-size:13px;color:#38bdf8;">'
        + '状态: <strong>' + esc(phaseText) + '</strong> ' + (p.phase === 'downloading' ? detail : '')
        + '<div class="progress-bar-bg"><div class="progress-bar-fill" style="width:' + percent + '%"></div></div>'
        + '</div>';
    }

    var errorHtml = proc.lastError
      ? '<div style="margin-top:8px;color:#ef4444;font-size:13px;">❌ 异常: ' + esc(proc.lastError) + '</div>'
      : '';

    var modeBadge = isWsl ? '🐧 WSL2' : isDocker ? '🐳 Docker' : '🖥️ Windows';
    var engineBadge = (isDocker && proc.dockerEngine === false)
      ? '<span class="badge" style="background:#ef4444;">Docker 引擎未运行</span>'
      : '';

    return '<div class="card" style="margin-bottom:24px;border-color:#0284c7;">'
      + '<h3><span>🐱 NapCatQQ 进程托管</span><span>'
      + '<span class="badge" style="background:#475569;margin-right:6px;">' + modeBadge + '</span>'
      + '<span class="badge" style="background:' + (proc.running ? '#22c55e' : proc.installed ? '#0284c7' : '#64748b') + '">'
      + (proc.running ? (containerized ? runtimeName + '运行中' : '运行中 (PID ' + esc(proc.pid) + ')') : (proc.installed ? '已安装' : '未安装'))
      + '</span></span></h3>'
      + '<div style="font-size:13px;color:#94a3b8;">'
      + (containerized ? runtimeName : '目录') + ': <code>' + esc(containerized ? (proc.containerName || 'napcat-dsh') : proc.installDir) + '</code>'
      + '<span style="margin-left:10px;">WS: <code>ws://127.0.0.1:' + esc(proc.wsPort || 3001) + '</code></span>'
      + '<span style="margin-left:10px;">WebUI: <code>http://127.0.0.1:' + esc(proc.webuiPort || 6099) + '</code></span>'
      + '</div>'
      + (engineBadge ? '<div style="margin-top:8px;">' + engineBadge + '</div>' : '')
      + progressHtml + errorHtml
      + '<div style="margin-top:12px;display:flex;gap:12px;align-items:center;">' + btnHtml + '</div>'
      + '</div>';
  }

  // 扫码登录框（napcat 视图）
  function renderQrBox(data) {
    var box = $('qr-container');
    if (!box) return;
    if (!data.napcat || !data.napcat.configured) {
      box.innerHTML = '<div class="muted">NapCat WebUI 未配置 —— 先在本页安装/启动 NapCat。</div>';
      return;
    }
    if (data.napcat.isLogin) {
      box.innerHTML = '<div style="color:#22c55e;font-size:14px;">✅ QQ 已登录（' + esc(data.napcat.uin || '') + '），OneBot 适配器将在数秒内自动连上。</div>';
      return;
    }
    var html = '<div class="qr-box">'
      + '<div style="font-size:12px;margin-bottom:6px;color:#cbd5e1;">扫码登录 QQ（过期会自动刷新）</div>'
      + '<img class="qr-img" src="/bot-gateway/api/qr/onebot11/image?t=' + Date.now() + '" alt="登录二维码" />'
      + '<div style="margin-top:8px;"><button class="btn" onclick="refreshQr()">刷新二维码</button></div>'
      + '</div>';
    if (data.napcat.quickLoginList && data.napcat.quickLoginList.length > 0) {
      html += '<div style="margin-top:8px;font-size:12px;">快速登录：';
      data.napcat.quickLoginList.forEach(function (q) {
        html += '<button class="btn" style="margin-right:4px;" onclick="quickLogin(\'' + esc(q.uin) + '\')">' + esc(q.nickName || q.uin) + '</button>';
      });
      html += '</div>';
    }
    box.innerHTML = html;
  }

  function renderTasks(tasks) {
    var tbody = $('tasks-table');
    if (!tbody) return;
    if (!tasks || tasks.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="color:#64748b;text-align:center;">暂无任务</td></tr>';
      return;
    }
    var html = '';
    tasks.forEach(function (t) {
      html += '<tr>'
        + '<td><code>' + esc(t.id) + '</code></td>'
        + '<td>' + esc(t.adapter) + '</td>'
        + '<td>' + esc(t.chatId) + '</td>'
        + '<td>' + esc(t.title) + '</td>'
        + '<td><span class="badge" style="background:' + (t.status === 'running' ? '#0284c7' : t.status === 'error' ? '#ef4444' : '#64748b') + '">' + esc(t.status) + '</span></td>'
        + '<td style="font-size:12px;color:#94a3b8;">' + esc(t.workspaceDir) + '</td>'
        + '</tr>';
    });
    tbody.innerHTML = html;
  }

  // ---------- NapCat / QR 操作 ----------
  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) { return res.json(); });
  }

  window.installNapCat = function () {
    post('/bot-gateway/api/napcat/install').then(function (data) {
      if (data.ok) alert('NapCat 一键安装任务已启动，请关注进度条！');
      else alert('安装发起失败: ' + data.error);
      lastSignature = '';
      updateDashboard();
    }).catch(function (e) { alert('请求报错: ' + e.message); });
  };

  window.startNapCat = function () {
    post('/bot-gateway/api/napcat/start').then(function (data) {
      if (!data.ok) alert('启动失败: ' + data.error);
      lastSignature = '';
      updateDashboard();
    }).catch(function (e) { alert('请求报错: ' + e.message); });
  };

  window.stopNapCat = function () {
    post('/bot-gateway/api/napcat/stop').then(function (data) {
      if (!data.ok) alert('停止失败: ' + data.error);
      lastSignature = '';
      updateDashboard();
    }).catch(function (e) { alert('请求报错: ' + e.message); });
  };

  window.refreshQr = function () {
    post('/bot-gateway/api/qr/onebot11/refresh').then(function () {
      lastSignature = '';
      updateDashboard();
    });
  };

  window.quickLogin = function (uin) {
    post('/bot-gateway/api/quick-login', { uin: uin }).then(function () {
      lastSignature = '';
      updateDashboard();
    });
  };

  // ---------- 设置表单 ----------
  function fetchSettings() {
    fetch('/bot-gateway/api/settings').then(function (res) { return res.json(); }).then(function (data) {
      if (data.ok && data.config) {
        populateForm(data.config);
        isFormPopulated = true;
      }
    }).catch(function (e) {
      console.error('获取 settings 失败:', e);
    });
  }

  function toListText(arr) {
    return Array.isArray(arr) ? arr.join('\n') : '';
  }

  function parseList(val) {
    if (!val) return [];
    return val.split(/[\n,]/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  function num(id, dft) {
    var v = Number(($(id) && $(id).value) || '');
    return isNaN(v) || v <= 0 ? dft : v;
  }

  function val(id) { var el = $(id); return el ? el.value.trim() : ''; }
  function chk(id) { var el = $(id); return el ? el.checked : false; }

  function populateForm(cfg) {
    var nap = cfg.napcat || {};
    var ad = cfg.adapters || {};
    var ob = ad.onebot11 || {};
    var qq = ad.qqofficial || {};
    var tg = ad.telegram || {};
    var fs = ad.feishu || {};
    var dt = ad.dingtalk || {};

    var m = cfg.model || {};

    function set(id, v) { var el = $(id); if (el) el.value = v; }
    function setChk(id, v) { var el = $(id); if (el) el.checked = v; }

    // napcat 视图：进程托管
    setChk('cfg-napcat-enabled', nap.enabled !== false);
    setChk('cfg-napcat-autoStart', nap.autoStart !== false);
    set('cfg-napcat-mode', nap.mode || 'wsl');
    set('cfg-napcat-mirror', nap.mirror || '');
    set('cfg-napcat-version', nap.version || '');
    set('cfg-napcat-wsPort', nap.wsPort || 3001);
    set('cfg-napcat-webuiPort', nap.webuiPort || 6099);

    // napcat 视图：onebot11 适配器
    setChk('cfg-ob11-enabled', ob.enabled !== false);
    set('cfg-ob11-mode', ob.mode || 'forward-ws');
    set('cfg-ob11-url', ob.url || 'ws://127.0.0.1:3001');
    set('cfg-ob11-listenPort', ob.listenPort || 3002);
    set('cfg-ob11-accessToken', ob.accessToken || '');
    set('cfg-ob11-allowUsers', toListText(ob.allowUsers));
    set('cfg-ob11-allowGroups', toListText(ob.allowGroups));

    // qqofficial
    setChk('cfg-qqofficial-enabled', !!qq.enabled);
    set('cfg-qqofficial-appId', qq.appId || '');
    set('cfg-qqofficial-clientSecret', qq.clientSecret || '');
    setChk('cfg-qqofficial-sandbox', !!qq.sandbox);
    set('cfg-qqofficial-allowUsers', toListText(qq.allowUsers));

    // telegram
    setChk('cfg-tg-enabled', !!tg.enabled);
    set('cfg-tg-token', tg.token || '');
    set('cfg-tg-apiBase', tg.apiBase || 'https://api.telegram.org');
    set('cfg-tg-allowUsers', toListText(tg.allowUsers));

    // feishu
    setChk('cfg-fs-enabled', !!fs.enabled);
    set('cfg-fs-appId', fs.appId || '');
    set('cfg-fs-appSecret', fs.appSecret || '');
    set('cfg-fs-allowUsers', toListText(fs.allowUsers));

    // dingtalk
    setChk('cfg-dt-enabled', !!dt.enabled);
    set('cfg-dt-clientId', dt.clientId || '');
    set('cfg-dt-clientSecret', dt.clientSecret || '');
    set('cfg-dt-allowUsers', toListText(dt.allowUsers));

    // common
    set('cfg-model-provider', m.provider || m.name || '');
    set('cfg-model-name', m.model || '');
    set('cfg-agentPreset', cfg.agentPreset || '');
    set('cfg-replyChunkChars', cfg.replyChunkChars || 1800);
    set('cfg-progressIntervalMs', cfg.progressIntervalMs || 180000);
    setChk('cfg-turnStartNotify', cfg.turnStartNotify !== false);
  }

  // 各视图保存按钮 -> 构造对应部分配置 -> POST（服务端深合并）
  window.saveView = function (viewName) {
    var payload = null;
    try {
      payload = buildPayload(viewName);
    } catch (e) {
      alert('❌ 收集表单数据失败: ' + e.message);
      return;
    }
    if (!payload) {
      alert('未知设置页: ' + viewName);
      return;
    }
    fetch('/bot-gateway/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (data.ok) {
        alert('✅ 设置已保存并热生效！');
        lastSignature = '';
        updateDashboard();
        if (viewName === 'qqofficial') window.refreshQqBotInfo();
      } else {
        alert('❌ 保存失败: ' + data.error);
      }
    }).catch(function (e) {
      alert('❌ 保存请求异常: ' + e.message);
    });
  };

  function buildPayload(viewName) {
    if (viewName === 'napcat') {
      return {
        napcat: {
          enabled: chk('cfg-napcat-enabled'),
          autoStart: chk('cfg-napcat-autoStart'),
          mode: val('cfg-napcat-mode') || 'wsl',
          mirror: val('cfg-napcat-mirror'),
          version: val('cfg-napcat-version'),
          wsPort: num('cfg-napcat-wsPort', 3001),
          webuiPort: num('cfg-napcat-webuiPort', 6099)
        },
        adapters: {
          onebot11: {
            enabled: chk('cfg-ob11-enabled'),
            mode: val('cfg-ob11-mode') || 'forward-ws',
            url: val('cfg-ob11-url') || 'ws://127.0.0.1:3001',
            listenPort: num('cfg-ob11-listenPort', 3002),
            accessToken: val('cfg-ob11-accessToken'),
            allowUsers: parseList(val('cfg-ob11-allowUsers')),
            allowGroups: parseList(val('cfg-ob11-allowGroups'))
          }
        }
      };
    }
    if (viewName === 'qqofficial') {
      return {
        adapters: {
          qqofficial: {
            enabled: chk('cfg-qqofficial-enabled'),
            appId: val('cfg-qqofficial-appId'),
            clientSecret: val('cfg-qqofficial-clientSecret'),
            sandbox: chk('cfg-qqofficial-sandbox'),
            allowUsers: parseList(val('cfg-qqofficial-allowUsers'))
          }
        }
      };
    }
    if (viewName === 'telegram') {
      return {
        adapters: {
          telegram: {
            enabled: chk('cfg-tg-enabled'),
            token: val('cfg-tg-token'),
            apiBase: val('cfg-tg-apiBase') || 'https://api.telegram.org',
            allowUsers: parseList(val('cfg-tg-allowUsers'))
          }
        }
      };
    }
    if (viewName === 'feishu') {
      return {
        adapters: {
          feishu: {
            enabled: chk('cfg-fs-enabled'),
            appId: val('cfg-fs-appId'),
            appSecret: val('cfg-fs-appSecret'),
            allowUsers: parseList(val('cfg-fs-allowUsers'))
          }
        }
      };
    }
    if (viewName === 'dingtalk') {
      return {
        adapters: {
          dingtalk: {
            enabled: chk('cfg-dt-enabled'),
            clientId: val('cfg-dt-clientId'),
            clientSecret: val('cfg-dt-clientSecret'),
            allowUsers: parseList(val('cfg-dt-allowUsers'))
          }
        }
      };
    }
    if (viewName === 'common') {
      return {
        model: {
          provider: val('cfg-model-provider'),
          model: val('cfg-model-name')
        },
        agentPreset: val('cfg-agentPreset'),
        replyChunkChars: num('cfg-replyChunkChars', 1800),
        progressIntervalMs: num('cfg-progressIntervalMs', 180000),
        turnStartNotify: chk('cfg-turnStartNotify')
      };
    }
    return null;
  }

  // ---------- QQ 官方机器人信息与扫码绑定 ----------
  window.refreshQqBotInfo = function () {
    var infoEl = $('qq-bot-info');
    if (!infoEl) return;
    fetch('/bot-gateway/api/qqofficial/bot-info').then(function (res) { return res.json(); }).then(function (d) {
      if (!d.ok) {
        infoEl.innerHTML = '⚠️ ' + esc(d.error || '获取失败');
        var fb = $('qq-qr-fallback');
        if (fb) fb.textContent = '填入凭证并保存后，这里会显示绑定二维码';
        return;
      }
      var b = d.bot || {};
      var html = '<div style="display:flex;align-items:center;gap:12px;margin-bottom:8px;">';
      if (b.avatar) {
        html += '<img src="' + esc(b.avatar) + '" alt="机器人头像" style="width:48px;height:48px;border-radius:8px;background:#334155;" />';
      }
      html += '<div><div style="font-size:16px;font-weight:600;color:#e2e8f0;">' + esc(b.username || '未命名机器人') + '</div>'
        + '<div style="font-size:12px;color:#64748b;">Bot ID: ' + esc(b.id) + '</div></div></div>'
        + '<div style="color:#22c55e;font-size:13px;">✅ 凭证有效（官方 API 验证通过）</div>';
      infoEl.innerHTML = html;

      var img = $('qq-qr-img');
      var fb2 = $('qq-qr-fallback');
      var link = $('qq-qr-link');
      if (b.shareUrl && img) {
        img.src = '/bot-gateway/api/qqofficial/qr.png?t=' + Date.now();
        img.style.display = '';
        if (fb2) fb2.style.display = 'none';
        if (link) {
          link.href = b.shareUrl;
          link.style.display = '';
        }
      } else {
        if (img) img.style.display = 'none';
        if (fb2) {
          fb2.style.display = '';
          fb2.textContent = '该机器人未提供分享链接';
        }
      }
    }).catch(function (e) {
      infoEl.innerHTML = '⚠️ 请求异常: ' + esc(e.message);
    });
  };

  // ---------- 启动 ----------
  var initial = (location.hash || '').replace('#/', '').replace('#', '');
  switchView(VIEWS.indexOf(initial) >= 0 ? initial : 'overview');
  updateDashboard();
  window.refreshQqBotInfo();
  setInterval(updateDashboard, 3000);
})();
