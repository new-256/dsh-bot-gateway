/**
 * @file index.mjs
 * @description DSH Bot Gateway 宿主插件入口文件（npm 标准包）。
 *              全量集成 OneBot11、QQ 官方机器人、Telegram、飞书与钉钉 5 大平台适配器，
 *              支持 NapCatQQ 一键安装与进程托管，支持 settings.json 持久化与运行时热生效 (reconfigure)。
 *
 * 安装（正常 npm 渠道）：`dsh plugin --profile <name> add dsh-bot-gateway`（或
 * `npm i dsh-bot-gateway` 装进 profile 的 node_modules），然后在组合里以裸包名挂载：
 *   - id: bot-gateway
 *     name: dsh-bot-gateway
 * 宿主半边 = 本文件（package.json main）；浏览器半边 = package.json 的 dsh.client 声明
 * + `./client` 导出（client.js）。运行时数据（settings/state/tasks/用户工作区）默认落在
 * `$DSH_HOME/bot-gateway/`，零配置开箱即用；版本更新 = 安装新版本包后重启 DSH。
 */

/** 产品版本号（语义化版本，对外展示/发布管理用；发布时与 package.json version 同步） */
const PLUGIN_VERSION = '0.3.10-beta';

import { Gateway } from './lib/core.js';
import { createAdapter as createOneBotAdapter } from './lib/adapters/onebot11.js';
import { createAdapter as createQqOfficialAdapter } from './lib/adapters/qqofficial.js';
import { createAdapter as createTelegramAdapter } from './lib/adapters/telegram.js';
import { createAdapter as createFeishuAdapter } from './lib/adapters/feishu.js';
import { createAdapter as createDingtalkAdapter } from './lib/adapters/dingtalk.js';
import { NapCatClient } from './lib/napcat.js';
import { createWebuiHandler } from './lib/webui.js';
import { createLogger, resolveBotGatewayPath } from './lib/util.js';
import { SettingsStore, deepMerge } from './lib/settings.js';
import { createNapCatProcessManager } from './lib/napcat-process.js';
import { resolve, dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { appendFile, writeFile, stat, cp, mkdir } from 'node:fs/promises';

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
  /** 记忆整理子代理专用模型：留空 = 跟随机器人默认模型（config.model → 系统默认）。
   *  整理是机械活（读文件/重组/写回），可指向更便宜的模型跑，不影响对话质量。
   *  不继承用户专属模型与全局用户默认模型。 */
  consolidationModel: { provider: '', model: '' },
  /** 全局规则（管理员维护，面板可改）：注入会话首轮前言，对所有用户所有人格
   *  生效，优先级最高；超过 2000 字符截断。例："回复默认用中文；结论先行"。
   *  （静态规则已迁工作区 AGENTS.md —— DSH 原生 agent-instructions 加载，见 lib/rulebook.js） */
  globalRules: '',
  users: {
    /** 新用户默认人格（allround | jubensha | minigame | companion | life | admin） */
    defaultPersona: 'allround',
    /** 全局用户默认模型（未单独设置模型的用户走这里；provider/model 需成对，留空跟随任务模型/系统默认） */
    defaultModel: { provider: '', model: '' },
    /** 粘性会话轮换阈值（回合数）：达到后在记忆沉淀完成时静默换新会话 —— 上下文由
     *  PROFILE/soul 记忆层重新锚定，旧会话事件日志封存磁盘。防成年累月单会话
     *  无限膨胀（磁盘日志与 resume 载入成本随年限线性增长）。0 = 关闭。 */
    sessionRotateTurns: 64,
    /** 用户数据根目录（所有用户专用文件夹的存放位置；留空 = <dsh-home>/bot-gateway/users）。
     *  修改后保存时自动把旧根目录数据拷贝到新位置（原目录保留为备份）。 */
    dataRoot: '',
  },
  /** 桌面截图监控：Electron desktopCapturer（非 Windows 原生工具）定时捕获全部屏幕，
   *  通过 onebot11 sendImage 主动推送给 allowUsers，滚动保留最近 keepLast 张。
   *  QQ 官方通道协议限制只允许被动回复，定时推送走 NapCat 个人号通道。 */
  desktopWatch: {
    enabled: false,
    /** 捕获间隔（秒），最小 5 */
    intervalSec: 60,
    /** 滚动保留最近多少张截图 */
    keepLast: 60,
    /** 截图存放目录；留空 = <statePath 目录>/screen-shots */
    outDir: '',
    /** electron.exe 路径；留空 = 自动探测 DSH 工作区 */
    electronPath: '',
    /** 模式A：定时自动推送（false = 只捕获不推送，/桌面 手动要图仍可用） */
    autoPush: true,
    /** 模式B：/桌面 手动命令触发（false = 命令回复已停用） */
    manualCommand: true,
    /** 推送目标；留空 = onebot11.allowUsers 全部私聊 */
    pushTo: [],
    /** 免打扰时段：时间段内不自动推送（截图照拍、滚动清理照做、/桌面 手动要图不受限）；
     *  期间新图只入档，结束后不积压补发 */
    dnd: {
      enabled: false,
      start: '23:00',   // HH:mm，可跨零点（如 23:00 → 08:00）
      end: '08:00',     // 与 start 相同视为关闭
    },
  },
  /** 多媒体入库：用户发来的图片/文档/语音/视频抓进其工作区（沙箱内），
   *  按月分区落盘 + data/media/index.jsonl 追加索引（agent 用 read_image/read/grep 自取）。 */
  media: {
    enabled: true,
    /** 单文件体积上限（字节，默认 20MB；超限只记跳过原因不落盘） */
    maxBytes: 20971520,
    /** 单条消息最多入库几个附件 */
    maxPerMessage: 6,
    /** 允许入库的类型：image | file | record（语音）| video */
    kinds: ['image', 'file', 'record', 'video'],
    /** 保留天数：0 = 永久保留；>0 时每小时最多清扫一次超期文件（索引保留记录） */
    retentionDays: 0,
    /** 单文件下载超时（毫秒） */
    timeoutMs: 30000,
  },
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
  gateway.version = PLUGIN_VERSION; // package.json 版本（发布语义）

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

  // 逐个启动并在失败时回滚已启动的适配器：任一个 start() 抛错都会让本函数抛出，
  // 调用点拿不到 controller（`controller = await mountAdapters(...)` 未赋值），
  // 于是清理阶段 `if (controller)` 跳过 → 已连上的 WS/定时器残留到进程退出，
  // 表现为「插件没挂上，但旧适配器还在收消息」。
  const started = [];
  const allAdapters = [
    ['onebot11', oneBotAdapter],
    ['qqofficial', qqAdapter],
    ['telegram', tgAdapter],
    ['feishu', fsAdapter],
    ['dingtalk', dtAdapter],
  ];
  try {
    for (const [name, adapter] of allAdapters) {
      await adapter.start();
      started.push([name, adapter]);
    }
  } catch (e) {
    log.error(`适配器启动失败，正在回滚已启动的 ${started.length} 个适配器:`, e.message);
    for (const [name, adapter] of started.reverse()) {
      try { await adapter.stop(); } catch (err) { log.warn(`回滚停止 ${name} 失败:`, err.message); }
    }
    try { await gateway.dispose(); } catch (err) { log.warn('回滚释放 Gateway 失败:', err.message); }
    throw e;
  }

  return {
    gateway,
    dispose: async () => {
      log.info('正在卸载 Gateway 与停止所有 5 大平台适配器...');
      for (const [name, adapter] of started) {
        try { await adapter.stop(); } catch (e) { log.warn(`停止 ${name} 适配器报错:`, e.message); }
      }
      try { await gateway.dispose(); } catch (e) { log.error('释放 Gateway 报错:', e); }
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
  //    注意：rawConfig.settingsPath 默认为空串，dirname('') === '.' 会把 boot.log 丢到
  //    进程 cwd（污染工作目录且不在数据目录旁）。必须与 SettingsStore 用同一套权威解析。
  const bootLogPath = join(dirname(resolveBotGatewayPath(rawConfig?.settingsPath, 'settings.json')), 'boot.log');
  // 全新安装时数据目录可能尚不存在，appendFile 会静默失败——恰恰丢掉最需要的首启诊断。
  // 首次写入前确保目录存在（只做一次）。
  let bootLogDirReady = false;
  const bootLog = async (msg) => {
    try {
      if (!bootLogDirReady) {
        await mkdir(dirname(bootLogPath), { recursive: true });
        bootLogDirReady = true;
      }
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

  /** 用户数据根目录变更迁移：旧根 → 新根（递归拷贝合并，原目录保留为备份，绝不丢数据） */
  const migrateUsersDataRoot = async (oldAbs, newAbs) => {
    try {
      if (!oldAbs || !newAbs || resolve(oldAbs) === resolve(newAbs)) return;
      if (!existsSync(oldAbs)) {
        log.warn(`用户数据迁移：旧目录不存在，跳过 (${oldAbs})`);
        return;
      }
      await mkdir(newAbs, { recursive: true });
      await cp(oldAbs, newAbs, { recursive: true, force: true });
      log.info(`✅ 用户数据已迁移：${oldAbs} → ${newAbs}（原目录保留为备份）`);
    } catch (e) {
      log.error(`用户数据迁移失败（${oldAbs} → ${newAbs}）: ${e.message} —— 新目录可能不完整，请人工检查`);
    }
  };

  const reconfigure = async (patchSettings) => {
    log.info('收到配置热更新请求，正在执行 reconfigure 流程...');

    // 用户数据根目录变更 → 先把旧根目录数据拷贝到新位置（原目录保留为备份，绝不丢数据）
    if (patchSettings?.users?.dataRoot !== undefined) {
      const newRoot = String(patchSettings.users.dataRoot || '').trim();
      const oldRoot = String(currentConfig?.users?.dataRoot || '').trim();
      if (newRoot !== oldRoot) {
        // 权威旧根：从还活着的 gateway 实例取（含默认回退）；新根为空 = 默认根
        const gw = controller?.gateway;
        const oldAbs = gw?.users?.usersRoot
          ? String(gw.users.usersRoot)
          : (oldRoot ? resolve(oldRoot) : null);
        const newAbs = newRoot
          ? resolve(newRoot)
          : (gw?.getPaths ? String(gw.getPaths().statePath).replace(/state\.json$/, 'users') : null);
        await migrateUsersDataRoot(oldAbs, newAbs);
      }
    }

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
