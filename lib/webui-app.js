/**
 * @file lib/webui-app.js
 * @description Bot Gateway 看板前端应用（独立脚本文件，规避模板字符串嵌套转义问题）。
 *              按平台拆分为独立设置页：总览 / QQ 个人号(NapCat) / QQ 官方 / Telegram / 飞书 / 钉钉 / 通用。
 *              hash 路由切换视图；各平台独立保存（服务端深合并部分配置，热生效）。
 */
(function () {
  'use strict';

  var VIEWS = ['overview', 'users', 'napcat', 'qqofficial', 'telegram', 'feishu', 'dingtalk', 'common'];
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

      if (currentView === 'users') fetchUsers();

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
      progressHtml = '<div style="margin-top:12px;font-size:13px;color:var(--dsw-alias-state-business-primary,#38bdf8);">'
        + '状态: <strong>' + esc(phaseText) + '</strong> ' + (p.phase === 'downloading' ? detail : '')
        + '<div class="progress-bar-bg"><div class="progress-bar-fill" style="width:' + percent + '%"></div></div>'
        + '</div>';
    }

    var errorHtml = proc.lastError
      ? '<div style="margin-top:8px;color:var(--dsw-alias-state-error-primary,#ef4444);font-size:13px;">❌ 异常: ' + esc(proc.lastError) + '</div>'
      : '';

    var modeBadge = isWsl ? '🐧 WSL2' : isDocker ? '🐳 Docker' : '🖥️ Windows';
    var engineBadge = (isDocker && proc.dockerEngine === false)
      ? '<span class="badge" style="background:var(--dsw-alias-state-error-primary,#ef4444);">Docker 引擎未运行</span>'
      : '';

    return '<div class="card" style="margin-bottom:24px;border-color:var(--dsw-alias-button-primary-fill,#0284c7);">'
      + '<h3><span>🐱 NapCatQQ 进程托管</span><span>'
      + '<span class="badge" style="background:var(--dsw-alias-border-l3,#475569);margin-right:6px;">' + modeBadge + '</span>'
      + '<span class="badge" style="background:' + (proc.running ? 'var(--dsw-alias-state-success-primary,#22c55e)' : proc.installed ? 'var(--dsw-alias-button-primary-fill,#0284c7)' : 'var(--dsw-alias-label-tertiary,#64748b)') + '">'
      + (proc.running ? (containerized ? runtimeName + '运行中' : '运行中 (PID ' + esc(proc.pid) + ')') : (proc.installed ? '已安装' : '未安装'))
      + '</span></span></h3>'
      + '<div style="font-size:13px;color:var(--dsw-alias-label-secondary,#94a3b8);">'
      + (containerized ? runtimeName : '目录') + ': <code>' + esc(containerized ? (proc.containerName || 'napcat-dsh') : proc.installDir) + '</code>'
      + '<span style="margin-left:10px;">WS: <code>ws://127.0.0.1:' + esc(proc.wsPort || 3001) + '</code></span>'
      + '<span style="margin-left:10px;">WebUI: <code>http://127.0.0.1:' + esc(proc.webuiPort || 6099) + '</code></span>'
      + '</div>'
      + (engineBadge ? '<div style="margin-top:8px;">' + engineBadge + '</div>' : '')
      + progressHtml + errorHtml
      + '<div style="margin-top:12px;display:flex;gap:12px;align-items:center;">' + btnHtml + '</div>'
      + '</div>';
  }

  // 账号胶囊列表（头像+昵称）。currentUin 命中的标「当前」并禁用；preferredUin 标「默认」
  // （= NapCat 持久化的下次启动自动登录账号）。action 为点击处理函数名。
  //
  // 安全：uin 会被嵌进 onclick 的 **JS 字符串字面量**里，而 esc() 只做 HTML 转义——
  // 浏览器会先把 attribute 里的 &#39; 解码回 '，那个单引号随即闭合 JS 字符串造成注入。
  // 因此把 uin 强制收敛为数字（QQ 号本就是数字），从根上消除该上下文。
  function acctChips(list, currentUin, action, preferredUin) {
    var html = '';
    list.forEach(function (q) {
      var uin = String(q.uin == null ? '' : q.uin).replace(/[^\d]/g, '');
      if (!uin) return;
      var isCur = currentUin && uin === String(currentUin);
      var isDef = preferredUin && uin === String(preferredUin) && !isCur;
      var label = esc(q.nickName || uin);
      var face = q.faceUrl
        ? '<img class="acct-face" src="' + esc(q.faceUrl) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'" />'
        : '<span class="acct-face acct-face-ph">' + esc((q.nickName || uin).slice(0, 1)) + '</span>';
      html += '<button type="button" class="acct-chip' + (isCur ? ' acct-chip-cur' : '') + '"'
        + (isCur ? ' disabled' : ' onclick="' + action + '(\'' + uin + '\')"')
        + ' title="' + esc(uin) + (isDef ? '（重启后自动登录此号）' : '') + '">'
        + face
        + '<span class="acct-name">' + label + '</span>'
        + (isCur ? '<span class="acct-tag">当前</span>' : isDef ? '<span class="acct-tag acct-tag-def">默认</span>' : '')
        + '</button>';
    });
    return html;
  }

  // 扫码登录框（napcat 视图）—— 状态驱动：未启动/启动中/已登录/待扫码 各有明确呈现
  function renderQrBox(data) {
    var box = $('qr-container');
    if (!box) return;
    var proc = data.napcatProc || {};

    if (!data.napcat || !data.napcat.configured) {
      box.innerHTML = '<div class="muted">NapCat WebUI 未配置 —— 先在本页安装/启动 NapCat。</div>';
      return;
    }

    if (data.napcat.isLogin) {
      var curNick = data.napcat.nick || '';
      var curUin = data.napcat.uin || '';
      var okHtml = '<div class="qr-state qr-state-ok">✅ QQ 已登录（'
        + esc(curNick ? curNick + ' · ' + curUin : curUin)
        + '），OneBot 适配器将在数秒内自动连上。</div>';
      // 账号切换列表：本机有会话票据的其它账号可一键顶号切换（官方 webui 同款机制）
      var list = (data.napcat.quickLoginList || []).filter(function (q) { return q && q.uin; });
      if (list.length > 1) {
        okHtml += '<div class="acct-switch"><span class="acct-switch-label">切换账号：</span>'
          + acctChips(list, curUin, 'switchAccount', data.napcat.preferredUin) + '</div>';
      }
      box.innerHTML = okHtml;
      return;
    }

    // NapCat 进程没在跑：不要渲染 <img>（避免空白框/裂图），直接给状态与操作
    if (!proc.running) {
      var installed = proc.installed;
      var busy = proc.installing || (proc.progress && proc.progress.phase && proc.progress.phase !== 'idle');
      box.innerHTML = '<div class="qr-state">'
        + '<div class="qr-state-title">' + (busy ? '⏳ NapCat 正在准备…' : (installed ? '⚠️ NapCat 尚未启动' : '📦 NapCat 尚未安装')) + '</div>'
        + '<div class="qr-state-hint">'
        + (busy
          ? '安装/启动进行中，完成后会自动刷新二维码。'
          : (installed
            ? '启动 NapCat 后此处会显示登录二维码；已登录过的账号将自动快速登录，通常无需扫码。'
            : '先在上方「NapCat 管理」执行一键安装。'))
        + '</div>'
        + '</div>';
      return;
    }

    // 进程已运行：webui 可能仍在引导，显示二维码 + 自动重试，并保留手动刷新
    var qrTs = Date.now();
    var html = '<div class="qr-box">'
      + '<div class="qr-caption">用手机 QQ 扫码登录（二维码过期会自动刷新）</div>'
      + '<div class="qr-frame"><img class="qr-img" src="/bot-gateway/api/qr/onebot11/image?t=' + qrTs + '" alt="登录二维码" '
      + 'onerror="qrImgError(this,0)" onload="qrImgLoaded(this)" /></div>'
      + '<div class="qr-actions"><button class="btn" onclick="refreshQr()">刷新二维码</button></div>'
      + '</div>';
    var ql = (data.napcat.quickLoginList || []).filter(function (q) { return q && q.uin; });
    if (ql.length > 0) {
      html += '<div class="qr-quicklogin"><span class="qr-quicklogin-label">快速登录：</span>'
        + acctChips(ql, '', 'quickLogin', data.napcat.preferredUin) + '</div>';
    }
    box.innerHTML = html;
  }

  function renderTasks(tasks) {
    var tbody = $('tasks-table');
    if (!tbody) return;
    if (!tasks || tasks.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="color:var(--dsw-alias-label-tertiary,#64748b);text-align:center;">暂无任务</td></tr>';
      return;
    }
    var html = '';
    tasks.forEach(function (t) {
      html += '<tr>'
        + '<td><code>' + esc(t.id) + '</code></td>'
        + '<td>' + esc(t.adapter) + '</td>'
        + '<td>' + esc(t.chatId) + '</td>'
        + '<td>' + esc(t.title) + '</td>'
        + '<td><span class="badge" style="background:' + (t.status === 'running' ? 'var(--dsw-alias-button-primary-fill,#0284c7)' : t.status === 'error' ? 'var(--dsw-alias-state-error-primary,#ef4444)' : 'var(--dsw-alias-label-tertiary,#64748b)') + '">' + esc(t.status) + '</span></td>'
        + '<td style="font-size:12px;color:var(--dsw-alias-label-secondary,#94a3b8);">' + esc(t.workspaceDir) + '</td>'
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
    post('/bot-gateway/api/qr/onebot11/refresh').then(function (data) {
      if (!data || !data.ok) {
        alert('刷新二维码失败：' + ((data && data.error) || '未知错误'));
        return;
      }
      lastSignature = '';
      updateDashboard();
    }).catch(function (e) { alert('刷新二维码请求失败：' + e.message); });
  };

  // 二维码图片加载失败：自动重试 8 次（NapCat 刚启动时 webui 需数十秒才就绪）
  window.qrImgError = function (img, attempt) {
    if (attempt < 8) {
      var frame = img && img.parentNode;
      if (frame && !frame.querySelector('.qr-spinner')) {
        var sp = document.createElement('div');
        sp.className = 'qr-spinner';
        sp.textContent = '二维码准备中…';
        frame.appendChild(sp);
      }
      if (img) img.classList.add('qr-img-pending');
      setTimeout(function () {
        if (!img || !img.parentNode) return;
        img.onerror = function () { window.qrImgError(this, attempt + 1); };
        img.src = '/bot-gateway/api/qr/onebot11/image?t=' + Date.now();
      }, 4000);
      return;
    }
    // 彻底失败：把整个二维码块替换为明确的提示块，不再留空白框
    var state = document.createElement('div');
    state.className = 'qr-state qr-state-warn';
    state.innerHTML = '<div class="qr-state-title">⚠️ 二维码暂不可用</div>'
      + '<div class="qr-state-hint">NapCat 可能仍在启动，请稍候后点「刷新二维码」重试。</div>';
    var box = img && img.closest ? img.closest('.qr-box') : null;
    if (box && box.parentNode) {
      box.parentNode.replaceChild(state, box);
    } else if (img && img.parentNode) {
      img.parentNode.replaceChild(state, img);
    }
  };

  // 图片加载成功：移除等待提示
  window.qrImgLoaded = function (img) {
    if (!img) return;
    img.classList.remove('qr-img-pending');
    var frame = img.parentNode;
    if (frame) { var sp = frame.querySelector('.qr-spinner'); if (sp) sp.remove(); }
  };

  window.quickLogin = function (uin) {
    post('/bot-gateway/api/quick-login', { uin: uin }).then(function (data) {
      if (!data || !data.ok) {
        alert('快速登录失败：' + ((data && data.error) || '未知错误'));
        return;
      }
      lastSignature = '';
      updateDashboard();
    }).catch(function (e) { alert('快速登录请求失败：' + e.message); });
  };

  // 切换账号：协议层顶号（与官方 webui 一致，无登出步骤）。当前会话会短暂掉线后以新号重连。
  window.switchAccount = function (uin) {
    if (!confirm('切换到 QQ ' + uin + ' ？\n当前账号会短暂下线，新账号使用本机会话票据登录（无需扫码）。')) return;
    post('/bot-gateway/api/switch-account', { uin: uin }).then(function (data) {
      if (data && data.ok === false) { alert('切换失败：' + (data.error || '未知错误')); return; }
      lastSignature = '';
      updateDashboard();
    }).catch(function (e) { alert('切换请求失败：' + e.message); });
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
    var cm = cfg.consolidationModel || {};
    set('cfg-agentPreset', cfg.agentPreset || '');
    var rulesEl = $('cfg-globalRules'); if (rulesEl) rulesEl.value = cfg.globalRules || '';
    set('cfg-users-defaultPersona', (cfg.users && cfg.users.defaultPersona) || 'allround');
    set('cfg-users-dataRoot', (cfg.users && cfg.users.dataRoot) || '');
    set('cfg-users-sessionRotateTurns', String((cfg.users && cfg.users.sessionRotateTurns) ?? 64));
    var mcfg = cfg.media || {};
    var mEl = $('cfg-media-enabled'); if (mEl) mEl.checked = mcfg.enabled !== false;
    set('cfg-media-maxMB', String(Math.max(1, Math.round((mcfg.maxBytes || 20971520) / 1048576))));
    set('cfg-media-maxPerMessage', String(mcfg.maxPerMessage || 6));
    set('cfg-media-retentionDays', String(mcfg.retentionDays || 0));
    // 模型下拉（执行模型 / 整理模型 / 用户默认模型）：等模型目录就绪后重建选项（值 = provider/model 或空）
    fetchModelsCatalog().then(function () {
      var box1 = $('cfg-model-box');
      if (box1) box1.innerHTML = modelSelectHtml('class="form-control" id="cfg-model" style="max-width:none"', cfg.model || null, '跟随系统默认');
      var box2 = $('cfg-cmodel-box');
      if (box2) box2.innerHTML = modelSelectHtml('class="form-control" id="cfg-cmodel" style="max-width:none"', cm, '跟随机器人默认');
      var box = $('users-defaultModel-box');
      if (box) box.innerHTML = modelSelectHtml('class="form-control" id="cfg-users-defaultModel"', (cfg.users && cfg.users.defaultModel) || null, '跟随任务模型');
    });
    set('cfg-replyChunkChars', cfg.replyChunkChars || 1800);
    set('cfg-progressIntervalMs', cfg.progressIntervalMs || 180000);
    setChk('cfg-turnStartNotify', cfg.turnStartNotify !== false);

    // 桌面截图监控（desktopWatch）
    var dw = cfg.desktopWatch || {};
    setChk('cfg-dw-enabled', !!dw.enabled);
    set('cfg-dw-intervalSec', dw.intervalSec || 60);
    set('cfg-dw-keepLast', dw.keepLast || 60);
    set('cfg-dw-pushTo', toListText(dw.pushTo));
    setChk('cfg-dw-autoPush', dw.autoPush !== false);
    setChk('cfg-dw-manualCommand', dw.manualCommand !== false);
    var dnd = dw.dnd || {};
    setChk('cfg-dw-dndEnabled', !!dnd.enabled);
    set('cfg-dw-dndStart', dnd.start || '23:00');
    set('cfg-dw-dndEnd', dnd.end || '08:00');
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
        model: parseModelValue(val('cfg-model')),
        agentPreset: val('cfg-agentPreset'),
        consolidationModel: parseModelValue(val('cfg-cmodel')),
        globalRules: (function () { var el = $('cfg-globalRules'); return el ? String(el.value || '').slice(0, 4000) : ''; })(),
        users: {
          defaultModel: parseModelValue(val('cfg-users-defaultModel')),
          defaultPersona: val('cfg-users-defaultPersona') || 'allround',
          sessionRotateTurns: Math.max(0, Math.floor(Number(val('cfg-users-sessionRotateTurns')) || 0)),
          dataRoot: val('cfg-users-dataRoot') || ''
        },
        media: {
          enabled: chk('cfg-media-enabled'),
          maxBytes: Math.max(1, num('cfg-media-maxMB', 20)) * 1048576,
          maxPerMessage: Math.max(1, num('cfg-media-maxPerMessage', 6)),
          retentionDays: Math.max(0, num('cfg-media-retentionDays', 0))
        },
        replyChunkChars: num('cfg-replyChunkChars', 1800),
        progressIntervalMs: num('cfg-progressIntervalMs', 180000),
        turnStartNotify: chk('cfg-turnStartNotify'),
        desktopWatch: {
          enabled: chk('cfg-dw-enabled'),
          intervalSec: Math.max(5, num('cfg-dw-intervalSec', 60)),
          keepLast: Math.max(5, num('cfg-dw-keepLast', 60)),
          autoPush: chk('cfg-dw-autoPush'),
          manualCommand: chk('cfg-dw-manualCommand'),
          pushTo: parseList(val('cfg-dw-pushTo')),
          dnd: {
            enabled: chk('cfg-dw-dndEnabled'),
            start: val('cfg-dw-dndStart') || '23:00',
            end: val('cfg-dw-dndEnd') || '08:00'
          }
        }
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
        html += '<img src="' + esc(b.avatar) + '" alt="机器人头像" style="width:48px;height:48px;border-radius:8px;background:var(--dsw-alias-border-l2,#334155);" />';
      }
      html += '<div><div style="font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,#e2e8f0);">' + esc(b.username || '未命名机器人') + '</div>'
        + '<div style="font-size:12px;color:var(--dsw-alias-label-tertiary,#64748b);">Bot ID: ' + esc(b.id) + '</div></div></div>'
        + '<div style="color:var(--dsw-alias-state-success-primary,#22c55e);font-size:13px;">✅ 凭证有效（官方 API 验证通过）</div>';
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

  // ---------- 用户管理 ----------
  var PERSONA_ORDER = ['allround', 'jubensha', 'minigame', 'companion', 'life', 'admin'];
  var personasMeta = null;
  var profileEditingKey = null;
  var modelsCatalog = null; // {systemDefault, groups:[{id,name,models:[{id,name}]}]}

  // 拉取可选模型目录（用户模型选择器 + 全局默认模型选择器共用）
  function fetchModelsCatalog() {
    if (modelsCatalog) return Promise.resolve(modelsCatalog);
    return fetch('/bot-gateway/api/models').then(function (res) { return res.json(); }).then(function (data) {
      if (data.ok) modelsCatalog = data;
      return modelsCatalog;
    }).catch(function () { return null; });
  }

  // 渲染模型下拉：value = "provider/model"；空 = 跟随（fallbackLabel）
  function modelSelectHtml(attrName, current, fallbackLabel) {
    var cur = (current && current.provider && current.model) ? (current.provider + '/' + current.model) : '';
    var stylePart = attrName.indexOf('style=') >= 0 ? '' : ' style="max-width:170px"';
    var html = '<select ' + attrName + stylePart + '>';
    html += '<option value="">' + esc(fallbackLabel) + '</option>';
    if (modelsCatalog && modelsCatalog.groups) {
      modelsCatalog.groups.forEach(function (g) {
        var prefix = g.id + '/';
        g.models.forEach(function (m) {
          var v = prefix + m.id;
          html += '<option value="' + esc(v) + '"' + (cur === v ? ' selected' : '') + '>'
            + esc((g.name || g.id) + ' · ' + (m.name || m.id)) + '</option>';
        });
      });
    }
    if (cur && (!modelsCatalog || !modelsCatalog.groups || !modelsCatalog.groups.some(function (g) {
      return g.models.some(function (m) { return g.id + '/' + m.id === cur; });
    }))) {
      html += '<option value="' + esc(cur) + '" selected>' + esc('⚠ ' + cur) + '</option>';
    }
    html += '</select>';
    return html;
  }

  // value "provider/model" -> {provider, model}
  function parseModelValue(v) {
    var s = String(v || '');
    var i = s.indexOf('/');
    return i > 0 ? { provider: s.slice(0, i), model: s.slice(i + 1) } : { provider: '', model: '' };
  }

  // 表内有聚焦的 select/input/textarea（如正在展开的下拉）时跳过本轮 innerHTML 重渲染 ——
  // 否则 3s 轮询会把用户开着的下拉直接干掉（"下拉框消失过快"的根因）
  function domInUse(rootEl) {
    var ae = document.activeElement;
    if (!rootEl || !ae || !rootEl.contains(ae)) return false;
    var t = ae.tagName;
    return t === 'SELECT' || t === 'INPUT' || t === 'TEXTAREA';
  }

  function fetchUsers() {
    fetch('/bot-gateway/api/users').then(function (res) { return res.json(); }).then(function (data) {
      if (!data.ok) {
        var tb = $('users-table');
        if (tb) tb.innerHTML = '<tr><td colspan="9">⚠️ ' + esc(data.error || '加载失败') + '</td></tr>';
        return;
      }
      personasMeta = data.personas || {};
      fetchModelsCatalog().then(function () {
        var tb2 = $('users-table');
        if (domInUse(tb2)) return; // 用户正在表内操作（下拉/输入），本轮跳过，关掉后下一轮自动追上
        renderUsers(data.users || []);
      });
    }).catch(function (e) {
      var tb = $('users-table');
      if (tb) tb.innerHTML = '<tr><td colspan="9">⚠️ 请求异常: ' + esc(e.message) + '</td></tr>';
    });
  }

  function renderUsers(users) {
    var tb = $('users-table');
    if (!tb) return;
    if (!users.length) {
      tb.innerHTML = '<tr><td colspan="9" class="muted">还没有用户发起过会话 —— 平台接入后，每个首次发消息的用户会自动建档（专用文件夹 + 人格）。</td></tr>';
      return;
    }
    var html = '';
    users.forEach(function (u) {
      var sel = '<select onchange="updateUserPersona(this)" data-key="' + esc(u.key) + '">';
      PERSONA_ORDER.forEach(function (pid) {
        var p = personasMeta && personasMeta[pid];
        if (!p) return;
        sel += '<option value="' + esc(pid) + '"' + (u.persona === pid ? ' selected' : '') + '>'
          + esc(p.icon + ' ' + p.label) + (p.sandbox === 'danger-full-access' ? '（无沙箱）' : '') + '</option>';
      });
      sel += '</select>';
      var modelSel = modelSelectHtml('onchange="updateUserModel(this)" data-key="' + esc(u.key) + '"', u.model, '跟随全局默认');
      var consBadge = '';
      if (u.consolidation) {
        if (u.consolidation.status === 'running') consBadge = ' <span style="color:var(--dsw-alias-state-business-primary,#38bdf8);font-size:11px;white-space:nowrap">✨整理中…</span>';
        else if (u.consolidation.status === 'done') consBadge = ' <span style="color:var(--dsw-alias-state-success-primary,#22c55e);font-size:11px" title="' + esc(u.consolidation.reason || '') + '">✨已整理</span>';
        else consBadge = ' <span style="color:#f87171;font-size:11px" title="' + esc(u.consolidation.reason || '') + '">✨整理失败</span>';
      }
      var stateBtn = u.blocked
        ? '<button class="btn" style="color:#f87171" onclick="updateUserBlocked(this,false)" data-key="' + esc(u.key) + '">⛔ 已停用（点击恢复）</button>'
        : '<button class="btn" style="color:var(--dsw-alias-state-success-primary,#22c55e)" onclick="updateUserBlocked(this,true)" data-key="' + esc(u.key) + '">✅ 正常（点击停用）</button>';
      var ops = '<button class="btn" onclick="openUserProfile(this)" data-key="' + esc(u.key) + '">📝 档案</button> '
        + '<button class="btn" onclick="consolidateUser(this)" data-key="' + esc(u.key) + '" title="后台子代理重组 PROFILE.md / soul / moments，不打扰对话">✨ 整理</button> '
        + '<button class="btn" onclick="resetUserWs(this)" data-key="' + esc(u.key) + '" title="解除粘性会话绑定，下一条消息按当前人格重新供给会话与文件夹">🔄 重置</button>';
      var last = u.lastActiveAt ? new Date(u.lastActiveAt).toLocaleString() : '-';
      html += '<tr>'
        + '<td>' + esc(u.source) + '</td>'
        + '<td>' + esc(u.account) + '</td>'
        + '<td>' + esc(u.displayName || u.userName || '-') + '</td>'
        + '<td>' + sel + consBadge + '</td>'
        + '<td>' + modelSel + '</td>'
        + '<td>' + stateBtn + '</td>'
        + '<td style="font-family:monospace;font-size:12px">' + esc(u.folder) + '</td>'
        + '<td style="font-size:12px">' + esc(last) + '</td>'
        + '<td style="white-space:nowrap">' + ops + '</td>'
        + '</tr>';
    });
    tb.innerHTML = html;
  }

  function postUser(payload, done, fail) {
    fetch('/bot-gateway/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (data.ok) { if (done) done(data); fetchUsers(); }
      else { alert('操作失败: ' + (data.error || '未知错误')); if (fail) fail(data); }
    }).catch(function (e) { alert('请求异常: ' + e.message); });
  }

  window.updateUserPersona = function (sel) {
    var key = sel.getAttribute('data-key');
    var persona = sel.value;
    postUser({ key: key, persona: persona }, function () {
      var p = personasMeta && personasMeta[persona];
      alert('人格已切换为「' + (p ? p.label : persona) + '」。\n· 沙箱权限与角色设定将在下一条消息生效\n· 已在运行的会话会即时收到新的沙箱策略');
    });
  };

  window.updateUserBlocked = function (btn, blocked) {
    var key = btn.getAttribute('data-key');
    if (blocked && !confirm('确定停用该用户？停用后其消息将被拒绝。')) return;
    postUser({ key: key, blocked: blocked });
  };

  window.resetUserWs = function (btn) {
    var key = btn.getAttribute('data-key');
    if (!confirm('重置工作区？将解除该用户的粘性会话绑定（原会话与任务记录保留），下一条消息会按当前人格重新建档建会话。')) return;
    postUser({ key: key, reset: true }, function () {
      alert('已重置。该用户的下一条消息将按当前人格重新供给会话与专用文件夹。');
    });
  };

  window.updateUserModel = function (sel) {
    var key = sel.getAttribute('data-key');
    var m = parseModelValue(sel.value);
    postUser({ key: key, model: m }, function (data) {
      var msg;
      if (!m.provider) {
        msg = '已改为跟随全局默认模型。';
      } else {
        msg = '模型已切换为 ' + m.provider + ' · ' + m.model + '。';
        if (data.modelNote === 'sticky') {
          msg += '\n注意：该用户有正在进行的粘性会话 —— 新模型将在下次「重置」或新会话时启用。';
        }
      }
      alert(msg);
    });
  };

  window.consolidateUser = function (btn) {
    var key = btn.getAttribute('data-key');
    postUser({ key: key, consolidate: true }, function (data) {
      if (data.consolidationStarted) {
        alert('✨ 记忆整理子代理已启动，正在后台重组该用户的 PROFILE.md / soul / moments（不打扰其对话，完成后人格栏会显示状态）。');
      } else {
        alert('该用户已有整理任务在后台运行，稍候即可。');
      }
    });
  };

  window.openUserProfile = function (btn) {
    var key = btn.getAttribute('data-key');
    profileEditingKey = key;
    fetch('/bot-gateway/api/users/profile?key=' + encodeURIComponent(key))
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (!data.ok) { alert('读取档案失败: ' + (data.error || '')); return; }
        var card = $('user-profile-editor');
        var label = $('profile-user-label');
        var ta = $('profile-content');
        if (card && ta) {
          if (label) label.textContent = key;
          ta.value = data.content || '';
          card.style.display = '';
          card.scrollIntoView({ behavior: 'smooth' });
        }
      })
      .catch(function (e) { alert('请求异常: ' + e.message); });
  };

  window.closeUserProfile = function () {
    var card = $('user-profile-editor');
    if (card) card.style.display = 'none';
    profileEditingKey = null;
  };

  window.saveUserProfile = function () {
    if (!profileEditingKey) return;
    var ta = $('profile-content');
    fetch('/bot-gateway/api/users/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: profileEditingKey, content: ta ? ta.value : '' })
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (data.ok) alert('档案已保存。');
      else alert('保存失败: ' + (data.error || ''));
    }).catch(function (e) { alert('请求异常: ' + e.message); });
  };

  // ---------- 启动 ----------
  var initial = (location.hash || '').replace('#/', '').replace('#', '');
  switchView(VIEWS.indexOf(initial) >= 0 ? initial : 'overview');
  updateDashboard();
  window.refreshQqBotInfo();

  // 3s 轮询：后端每次 /api/status 都要打数个 NapCat 接口，页面不可见（后台标签页/
  // 最小化）时停掉；回到前台立即刷一次再恢复轮询，pagehide 里彻底清理定时器。
  var dashboardTimer = setInterval(updateDashboard, 3000);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (dashboardTimer) { clearInterval(dashboardTimer); dashboardTimer = null; }
      return;
    }
    updateDashboard();
    if (!dashboardTimer) dashboardTimer = setInterval(updateDashboard, 3000);
  });
  window.addEventListener('pagehide', function () {
    if (dashboardTimer) { clearInterval(dashboardTimer); dashboardTimer = null; }
  });
})();
