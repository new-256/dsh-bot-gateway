/**
 * @file index.mjs
 * @description DSH Bot Gateway 宿主插件入口文件。
 *              全量集成 OneBot11、QQ 官方机器人、Telegram、飞书与钉钉 5 大平台适配器，
 *              支持 NapCatQQ 一键安装与进程托管，支持 settings.json 持久化与运行时热生效 (reconfigure)。
 *
 * ⚠️ 热重载机制（重要，改源码时必读）：
 * Node ESM 模块缓存按完整 URL（含 query）键控。cordis.patch.yml 里入口带 `?v=N`，
 * bump 入口版本只会重新求值本文件；所有 import（含 lib 内部互相 import）都必须
 * 统一携带相同的 ?v=N 才能整体绕开旧缓存。
 * 【改任何源码后的热重载步骤】把全部文件里的 `?v=N` 全局替换为 `?v=N+1`
 * （本文件 V 常量、lib/*.js 与 lib/adapters/*.js 内部的 import、cordis.patch.yml 入口），
 * 三处缺一不可。只改 config 则无需 bump，loader 自动重挂。
 */

/** 产品版本号（语义化版本，对外展示/发布管理用；变更记录见 CHANGELOG.md） */
const PLUGIN_VERSION = '0.0.6-beta';

/** 模块版本：每次修改任一源码文件后 +1（同步 bump lib 内部 import 与 patch.yml） */
const V = '23';

const { Gateway } = await import(`./lib/core.js?v=${V}`);
const { createAdapter: createOneBotAdapter } = await import(`./lib/adapters/onebot11.js?v=${V}`);
const { createAdapter: createQqOfficialAdapter } = await import(`./lib/adapters/qqofficial.js?v=${V}`);
const { createAdapter: createTelegramAdapter } = await import(`./lib/adapters/telegram.js?v=${V}`);
const { createAdapter: createFeishuAdapter } = await import(`./lib/adapters/feishu.js?v=${V}`);
const { createAdapter: createDingtalkAdapter } = await import(`./lib/adapters/dingtalk.js?v=${V}`);
const { NapCatClient } = await import(`./lib/napcat.js?v=${V}`);
const { createWebuiHandler } = await import(`./lib/webui.js?v=${V}`);
const { createLogger } = await import(`./lib/util.js?v=${V}`);
const { SettingsStore, deepMerge } = await import(`./lib/settings.js?v=${V}`);
const { createNapCatProcessManager } = await import(`./lib/napcat-process.js?v=${V}`);
import { resolve, dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { appendFile, writeFile, stat } from 'node:fs/promises';

export const name = 'bot-gateway';

/** 默认配置定义 */
const DEFAULTS = {
  settingsPath: '',
  tasksRoot: '',
  statePath: '',
  replyChunkChars: 1800,
  progressIntervalMs: 180000,
  turnStartNotify: true,
  turnTimeoutMs: 0,
  model: {},
  agentPreset: '',
  napcat: {
    enabled: true,
    autoStart: true,
    /** 运行模式：'wsl'（默认，Windows 内置 WSL2 直跑官方镜像，免 Docker）| 'docker'（需 Docker Desktop）| 'windows'（实验性） */
    mode: 'wsl',
    /** wsl 模式数据目录（config + 发行版 VHD） */
    wslDataDir: '',
    /** docker 模式数据目录（config 挂载卷） */
    dockerDataDir: '',
    /** windows 模式安装目录 */
    installDir: '',
    version: '',
    mirror: '',
    wsPort: 3001,
    webuiPort: 6099,
  },
  adapters: {
    onebot11: {
      enabled: true,
      mode: 'forward-ws',
      url: 'ws://127.0.0.1:3001',
      accessToken: '',
      listenPort: 3002,
      listenHost: '127.0.0.1',
      selfId: 0,
      groupTrigger: 'mention',
      groupPrefix: '/bot',
      allowUsers: [],
      allowGroups: [],
      napcatWebui: { url: 'http://127.0.0.1:6099', token: '' }
    },
    qqofficial: { enabled: false, appId: '', clientSecret: '', sandbox: false, gatewayUrl: '', allowUsers: [] },
    telegram: { enabled: false, token: '', apiBase: 'https://api.telegram.org', allowUsers: [] },
    feishu: { enabled: false, appId: '', appSecret: '', domain: 'https://open.feishu.cn', allowUsers: [] },
    dingtalk: { enabled: false, clientId: '', clientSecret: '', allowUsers: [] }
  }
};

/**
 * 校验与深度合并配置
 */
function validateAndMergeConfig(userConfig) {
  const cfg = deepMerge(DEFAULTS, userConfig || {});

  // 端口/URL 语法防错校验 (如果已启用)
  const ob11 = cfg.adapters?.onebot11;
  if (ob11?.enabled) {
    if (ob11.mode === 'forward-ws' && ob11.url) {
      try {
        new URL(ob11.url);
      } catch {
        throw new Error(`[bot-gateway] onebot11.url 非法: "${ob11.url}"`);
      }
    }
    if (ob11.mode === 'reverse-ws' && ob11.listenPort) {
      const p = Number(ob11.listenPort);
      if (!Number.isInteger(p) || p <= 0 || p > 65535) {
        throw new Error(`[bot-gateway] onebot11.listenPort 非法: "${ob11.listenPort}"`);
      }
    }
  }

  const tg = cfg.adapters?.telegram;
  if (tg?.enabled && tg.apiBase) {
    try {
      new URL(tg.apiBase);
    } catch {
      throw new Error(`[bot-gateway] telegram.apiBase 非法: "${tg.apiBase}"`);
    }
  }

  const fs = cfg.adapters?.feishu;
  if (fs?.enabled && fs.domain) {
    try {
      new URL(fs.domain);
    } catch {
      throw new Error(`[bot-gateway] feishu.domain 非法: "${fs.domain}"`);
    }
  }

  // 路径归一化：installDir / dockerDataDir / wslDataDir 为空时跟随 statePath 所在目录。
  // （junction 挂载导致模块路径探测不到 dsh-home，必须依赖显式 statePath 锚定）
  if (cfg.statePath) {
    if (!cfg.napcat?.installDir) {
      cfg.napcat.installDir = resolve(dirname(String(cfg.statePath)), 'napcat');
    }
    if (!cfg.napcat?.dockerDataDir) {
      cfg.napcat.dockerDataDir = resolve(dirname(String(cfg.statePath)), 'napcat-docker');
    }
    if (!cfg.napcat?.wslDataDir) {
      cfg.napcat.wslDataDir = resolve(dirname(String(cfg.statePath)), 'napcat-wsl');
    }
  }

  return cfg;
}

/**
 * 创建并挂载 Gateway 及 5 大平台适配器
 * @param {object} napcatManager - NapCat 进程管理器（用于 wsl 模式端点解析）
 */
async function mountAdapters(ctx, config, log, napcatManager) {
  log.info('正在实例化与构建 Gateway 核心...');
  const gateway = new Gateway(ctx, config);
  gateway.version = PLUGIN_VERSION;

  // wsl 模式下 WSL2 的 localhost 转发中继不可靠（端口转发会静默失效导致 WS 1006 断连），
  // 把 127.0.0.1/localhost 端点改写为 WSL 虚拟机 IP 直连；其余模式原样返回
  const resolveNapcatEndpoint = async (url) => {
    if (!url || !config?.napcat || (config.napcat.mode || 'wsl') !== 'wsl') return url;
    const ip = await napcatManager.getWslIp().catch(() => null);
    if (!ip) return url;
    const rewritten = String(url).replace(/\/\/(127\.0\.0\.1|localhost)(?=[:\/])/, `//${ip}`);
    if (rewritten !== url) log.info(`[wsl] 绕过 localhost 中继直连: ${url} → ${rewritten}`);
    return rewritten;
  };

  const oneBotAdapter = createOneBotAdapter('onebot11', config.adapters.onebot11, {
    log: createLogger('onebot11'),
    core: gateway,
    config,
    resolveEndpoint: resolveNapcatEndpoint,
  });
  gateway.registerAdapter(oneBotAdapter);

  const qqAdapter = createQqOfficialAdapter('qqofficial', config.adapters.qqofficial, {
    log: createLogger('qqofficial'),
    core: gateway,
    config,
  });
  gateway.registerAdapter(qqAdapter);

  const tgAdapter = createTelegramAdapter('telegram', config.adapters.telegram, {
    log: createLogger('telegram'),
    core: gateway,
    config,
  });
  gateway.registerAdapter(tgAdapter);

  const fsAdapter = createFeishuAdapter('feishu', config.adapters.feishu, {
    log: createLogger('feishu'),
    core: gateway,
    config,
  });
  gateway.registerAdapter(fsAdapter);

  const dtAdapter = createDingtalkAdapter('dingtalk', config.adapters.dingtalk, {
    log: createLogger('dingtalk'),
    core: gateway,
    config,
  });
  gateway.registerAdapter(dtAdapter);

  await gateway.init();
  await oneBotAdapter.start();
  await qqAdapter.start();
  await tgAdapter.start();
  await fsAdapter.start();
  await dtAdapter.start();

  return {
    gateway,
    dispose: async () => {
      log.info('正在卸载 Gateway 与停止所有 5 大平台适配器...');
      try {
        await oneBotAdapter.stop();
        await qqAdapter.stop();
        await tgAdapter.stop();
        await fsAdapter.stop();
        await dtAdapter.stop();
        await gateway.dispose();
      } catch (e) {
        log.error('清理过程报错:', e);
      }
    }
  };
}

/**
 * Cordis 插件入口函数
 * @param {object} ctx - Cordis Context
 * @param {object} rawConfig - 原始用户配置
 */
export function apply(ctx, rawConfig) {
  const log = createLogger('plugin');
  log.info(`正在挂载 DSH Bot Gateway 插件 (v${PLUGIN_VERSION})...`);

  // 0. 启动自检日志：后端 stderr 对桌面用户不可见，启动竞态/失败落盘可诊断
  //    （写入 <settingsPath 目录>/boot.log，超过 256KB 自动重写）
  const bootLogPath = join(dirname(String(rawConfig?.settingsPath || DEFAULTS.settingsPath)), 'boot.log');
  const bootLog = async (msg) => {
    try {
      const line = `[${new Date().toISOString()}] [v${PLUGIN_VERSION}] ${msg}\n`;
      const st = await stat(bootLogPath).catch(() => null);
      if (st && st.size > 262144) await writeFile(bootLogPath, line, 'utf8');
      else await appendFile(bootLogPath, line, 'utf8');
    } catch {}
  };
  bootLog('插件挂载开始');

  // 1. 创建 SettingsStore
  const settingsStore = new SettingsStore({
    settingsPath: rawConfig?.settingsPath || DEFAULTS.settingsPath
  });

  let currentConfig = validateAndMergeConfig(rawConfig);
  let controller = null;

  const getConfig = () => currentConfig;

  // 2. 创建 NapCat 进程管理器 (生命周期跨 reconfigure 保持单一实例)
  const napcatProc = createNapCatProcessManager({
    log: createLogger('napcat-proc'),
    getConfig,
    settingsStore
  });

  // 3. 运行时热生效 (reconfigure)
  const reconfigure = async (patchSettings) => {
    log.info('收到配置热更新请求，正在执行 reconfigure 流程...');

    if (patchSettings) {
      await settingsStore.save(patchSettings);
    }

    const settingsJson = settingsStore.getSettings();
    const mergedConfig = validateAndMergeConfig(deepMerge(deepMerge(DEFAULTS, rawConfig || {}), settingsJson));
    currentConfig = mergedConfig;

    if (controller) {
      await controller.dispose();
      controller = null;
    }

    if (napcatProc.status().installed) {
      await napcatProc.ensureConfigs().catch((e) => log.error('ensureConfigs 过程报错:', e));
    }

    controller = await mountAdapters(ctx, currentConfig, log, napcatProc);
    log.info('🎉 运行时热生效 (reconfigure) 已成功完成！');
  };

  // 4. webui 路由注册（服务就绪驱动）
  // webServer 是异步就绪的服务（listen 绑定 + 注入 webStartup 依赖链）：启动竞态下
  // 可能晚于本插件 apply —— 一次性 ctx.get 会永远错过并静默禁用看板（表现为
  // /bot-gateway/ 404 空白页、重启后偶发不挂载）。改用 ctx.inject 子纤维：
  // 服务出现即挂路由；适配器装配不受影响（无 webServer 的 profile 仅看板降级）。
  const mountWebuiRoutes = (webCtx) => {
    const webServer = webCtx.get('webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      log.warn('webServer 服务缺少 register 方法，跳过看板路由');
      return;
    }
    log.info('webServer 服务就绪，挂载 /bot-gateway/ 路由看板');
    bootLog('webServer 就绪，/bot-gateway/ 路由已挂载');

    // NapCatClient 按配置缓存复用（避免每次状态轮询都新建实例重复登录 WebUI）
    let cachedClient = null;
    let cachedClientKey = '';
    const getNapcatClient = () => {
      const napcatCfg = currentConfig.adapters?.onebot11?.napcatWebui || {};
      const key = `${napcatCfg.url || ''}|${napcatCfg.token || ''}`;
      if (!cachedClient || cachedClientKey !== key) {
        cachedClient = new NapCatClient({
          url: napcatCfg.url,
          token: napcatCfg.token,
          // wsl 模式下直连 WSL 虚拟机 IP（绕过不可靠的 localhost 转发中继）
          resolveUrl: async (url) => {
            if (!url || (currentConfig.napcat?.mode || 'wsl') !== 'wsl') return url;
            const ip = await napcatProc.getWslIp().catch(() => null);
            if (!ip) return url;
            return String(url).replace(/\/\/(127\.0\.0\.1|localhost)(?=[:\/])/, `//${ip}`);
          },
        });
        cachedClientKey = key;
      }
      return cachedClient;
    };

    const handler = createWebuiHandler({
      getGateway: () => controller?.gateway,
      getNapcatClient,
      napcatProc,
      settingsStore,
      reconfigure,
      getEffectiveConfig: () => currentConfig,
      version: PLUGIN_VERSION,
      onNapcatInstalled: async () => {
        // 安装完成后 token 已写入 settings.json，触发一次 reconfigure 让
        // 内存中的 currentConfig（含扫码中继配置）立即生效
        try {
          await reconfigure();
          // 安装完成后按 autoStart 决定是否直接拉起进程
          const cfg = getConfig();
          if (cfg.napcat?.enabled && cfg.napcat?.autoStart) {
            await napcatProc.start().catch((e) => log.error('NapCat 自动启动失败:', e));
          }
        } catch (e) {
          log.error('安装后 reconfigure 失败:', e);
        }
      },
      // 浏览器半边注册诊断（/api/client）：clientModules 是可选服务
      getClientModules: () => webCtx.get('clientModules'),
    });

    webCtx.effect(() => {
      return webServer.register({
        kind: 'prefix',
        path: '/bot-gateway',
        handler,
      });
    }, 'bot-gateway: webui route');
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], mountWebuiRoutes);
  } else {
    // 宿主过旧或测试 mock 无 inject 能力：一次性探测兜底（无法等晚就绪的服务）
    mountWebuiRoutes(ctx);
  }

  // 5. 异步启动全流程
  (async () => {
    try {
      const settingsJson = await settingsStore.load();
      currentConfig = validateAndMergeConfig(deepMerge(deepMerge(DEFAULTS, rawConfig || {}), settingsJson));

      // 若 NapCat 已安装且设置了 autoStart 则自动拉起
      const napcatMode = currentConfig.napcat?.mode === 'windows'
        ? 'windows'
        : currentConfig.napcat?.mode === 'docker' ? 'docker' : 'wsl';
      let alreadyInstalled = false;
      if (napcatMode === 'docker') {
        // docker 模式：已生成配置即可启动（容器由 start() 保证）
        alreadyInstalled = Boolean(currentConfig.napcat?.dockerDataDir) &&
          existsSync(join(currentConfig.napcat.dockerDataDir, 'config', 'webui.json'));
      } else if (napcatMode === 'wsl') {
        // wsl 模式：安装标记存在即可启动（发行版由 start() 保证）
        alreadyInstalled = Boolean(currentConfig.napcat?.wslDataDir) &&
          existsSync(join(currentConfig.napcat.wslDataDir, 'installed.marker'));
      } else {
        alreadyInstalled = napcatProc.status().installed;
      }

      if (currentConfig.napcat?.enabled && currentConfig.napcat?.autoStart && alreadyInstalled) {
        napcatProc.start().catch((e) => log.error('NapCat 自动启动失败:', e));
      }

      controller = await mountAdapters(ctx, currentConfig, log, napcatProc);
      log.info('DSH Bot Gateway 插件启动完毕 (5 平台 + NapCat 托管 + Settings 热生效)');
      bootLog(`启动完毕：适配器已装配（mode=${currentConfig.napcat?.mode || 'wsl'}, autoStart=${currentConfig.napcat?.autoStart ? 'on' : 'off'}）`);
    } catch (e) {
      log.error('插件启动失败:', e);
      bootLog(`启动失败: ${e?.stack || e}`);
    }
  })();

  // 6. 声明对称清理 Disposer
  ctx.effect(() => async () => {
    log.info('清理 bot-gateway 插件句柄、适配器与 NapCat 托管进程...');
    bootLog('插件卸载（fiber 清理）');
    try {
      if (controller) {
        await controller.dispose();
      }
      napcatProc.dispose();
    } catch (e) {
      log.error('清理过程报错:', e);
    }
  }, 'bot-gateway: disposer');
}
