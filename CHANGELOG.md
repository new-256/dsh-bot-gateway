# 更新日志（Changelog）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

每个版本标注**适配 DSH 版本**（该版本发布时实测通过的 DeepSeek Harness 版本；
查询当前 DSH 版本：`dsh --version` 或看「设置 → 关于」）。

## [0.0.7-beta] - 2025-09-03

> **适配 DSH：0.1.2-alpha.4**（实测版本）

### 修复（诊断日志）
- **debug.log 垃圾刷屏根治**：`agent/status`/`agent/error` 监听自 0.0.1-beta 起
  一直用错误的 `(agent, payload)` 双参解构 —— 实际契约是单对象参数
  （`{agent, status}` / `{agent, turn, step, error}`，dsh-agent 事件目录），
  导致每条全 App 广播的 agent 状态迁移都记成 `agent/status id=?: undefined`
  （5 天灌入 850+ 行垃圾，包括本地会话 agent 的无关事件）。修正解构并
  **只记录本插件管理的会话**（tasks/chats 里的 sessionId 集合过滤），
  无关 agent 的迁移不再进入 debug.log；历史垃圾已一次性清理（1309→457 行）。
- 修正后日志格式：`agent/status session=<id>: idle|running`、
  `agent/error session=<id> turn=N step=N: <错误>`（真正可读可诊断）。

### 变更（测试工具）
- `test/mock-onebot-server.mjs` 的状态 API 地址从硬编码旧端口改为
  `--api=127.0.0.1:<后端端口>` 参数（后端端口随 DSH Desktop 重启漂移，
  硬编码必失效）；文档注明需临时把 OneBot11 切到 forward-ws 指向 Mock。

## [0.0.6-beta] - 2025-09-02

> **适配 DSH：0.1.2-alpha.4**（向前兼容 0.1.1-rc.2 宿主半边；浏览器半边
> 依赖 0.1.2 的按包名注册机制，见下）。`package.json` 新增
> `dsh.compat = { minDshVersion, testedDshVersion }` 字段声明适配范围。

### 适配（DSH 0.1.1 → 0.1.2-alpha.4 升级带来的三大破坏性变更逐一取证与适配）
- **浏览器半边注册机制变更**：0.1.1 经组合树的裸包名行（`bot-gateway`）注册
  client bundle，花名册行 id 为 `bot-gateway`；0.1.2 改为从 Loader 条目定位
  `package.json`（`locatePkgJson` 的 `nearestPackage` 走查要求清单 `name` 与
  条目名一致），宿主行的 `file://` 路径走查命中本包，按清单名
  **`dsh-bot-gateway`** 注册。适配：client.js 的 `__ModuleLoader__.load` 工厂
  注册 id 与 `slots.register` 分区 id 同步改为 `dsh-bot-gateway`（0.1.2 的
  `arrive()` 严格要求工厂注册 id === 花名册行 id，否则抛
  `loaded without registering` 导致设置分区静默缺失）；裸包名行在 0.1.2 下
  名称不匹配自动失效（保留作 0.1.1 回退路径，无副作用）。
- **client bundle 分发 URL 变更**：0.1.1 直接服务 `/plugins/<id>/client.js`；
  0.1.2 改为组合 URL（`/plugins/??<id>/client.js&rev=<rev>`，按
  bootstrap/application 两阶段批量合并，rev 为不透明分配值）。对插件透明
  （URL 由注册表组装），但意味着**外部无法再靠探测旧 URL 验证注册状态**。
- **Web 鉴权加固**：0.1.2 的 `/` 与插件 URL 需启动令牌换 cookie；本插件
  自有路由（`/bot-gateway/`、`/bot-gateway/api/*`）为直连路由不受影响。

### 新增（浏览器半边注册自证 —— `/bot-gateway/api/client`）
- 新诊断端点：读宿主 `clientModules` 服务的 `graph()`，报告本插件 client
  bundle 是否进入 `window.__DSH_BOOT__` 花名册（兼容 0.1.1 的 `bot-gateway`
  与 0.1.2 的 `dsh-bot-gateway` 两种行 id）、完整 URL/rev、模块总数与名单。
  0.1.2 的 Web 鉴权与不透明 rev 使外部探测失效，从插件内部自证是唯一可靠
  手段；DSH < 0.1.1（无此服务）时报告 `available: false`，插件自身不受影响。

### 修复（部署经验固化）
- **0.1.2 下家级补丁热重载偶发停摆**：连续多次 `?v` bump 后
  `watchUserPatches` 停止响应（本机实测 3 次连续重载后失效），后续 bump
  静默无效。规避：改完 `?v` 后以 boot.log / `/api/status` 版本号确认真正
  重载，未生效时重启 DSH Desktop（冷启动必读最新组合，无此问题）。
- 同名坑二次踩踏记录：改 `lib/*.js` 后只 bump patch `?v` 不 bump `V` 常量，
  模块缓存仍供旧版 —— 本次 webui.js 诊断端点两轮"改了没生效"皆因于此。

## [0.0.5-beta] - 2025-08-29

> **适配 DSH：0.1.1-rc.2**（发布时实测版本）

### 新增（账号粘性会话 + 标题钉住）
- **每个远程账号固定一个持久 DSH 会话**：一个群或一个私聊用户的所有消息、
  所有任务（含 `/new`）都进同一会话，跨 DSH 重启自动 resume 续用；
  `chat` 记录新增 `sessionId`/`workspaceDir` 字段随 state.json 持久化。
- **会话标题钉住为 `来源-用户类型-账号-远程会话`**（如
  `QQ-群组-88888-远程会话`）：通过 `sessionTitle.rename`（user 来源
  session/title 事件）永久压制 LLM 自动命名，DSH 侧边栏一眼可辨来源；
  已钉住时不重复追加事件。
- **工作区随会话粘住**：DSH 会话与 cwd 绑定不可更换 —— 账号首个任务确立
  工作目录后，后续 `--cwd`/`/cwd` 不再更换（回复提示已绑定）。
- **旧 state.json 自动迁移**：无 `sessionId` 的 chat 从活跃任务继承，迁移
  结果立即落盘，用户零操作。
- **共享 agent 安全**：粘性会话下多任务共用一个 agent —— 复用方不接管
  dispose（防误拆）；`/stop` 仅对当前活跃任务真正 cancel（防误杀共享
  agent 上属于活跃任务的进行中轮次）。
- **自愈联动**：already-exists 自愈换新会话时同步更新 chat 的粘性记录，
  避免下一个 `/new` 撞同一残留条目。

### 修复（部署流程）
- **lib 修改未上线的坑**：`index.mjs` 内部 `?v=${V}` 导入按 URL 缓存 ——
  只 bump patch 入口 `?v=N` 不够，改了 `lib/*.js` 必须 bump `V` 常量
  （本次 19→20）。今天下午的自愈修复因此曾一度未真正生效，已修正部署。

## [0.0.4-beta] - 2025-08-29

> **适配 DSH：0.1.1-rc.2**（发布时实测版本）

### 修复（续聊失败：session "..." already exists）
- **症状**：QQ 续聊任务时报 `❌ [任务号] 建立任务会话失败: session "…" already exists`，
  任务被标记 error。
- **根因**（三层叠加，逐层取证）：
  1. 用户在 GUI 侧边栏删除过该任务的会话（session-cleaner 把会话文件移入
     `dsh-home\.session-cleaner-trash\`，取证：回收站目录时间戳与 .trash-info.json）；
  2. 但 GUI 打开会话时在 sessions store（内存）留下的条目未随删除释放 —— 残留
     「僵尸条目」：无 agent 句柄、无磁盘文件，`agents.get()` 与 `persistence.list()`
     都接不住它；
  3. 插件的 ensureAgentHandle 走到第 3 步 `agents.create`（内部 sessions.prepare/
     enter）撞上该条目 → 抛 `session "id" already exists`（dsh-session 源码
     prepare/enter 的重复检查）。
- **修复**：create 撞 `already exists` 时**换新 sessionId 自愈重试**（同步更新
  tasksBySession 索引与 state.json 持久化）—— 原会话文件已不可用，新开一轮无损，
  任务不中断；其余错误照常抛出。
- **验证**：smoke 测试新增用例 8（故障注入 mock：create 对旧 sessionId 抛一次
  already exists → 断言换新 sessionId、agent 挂载、followup 执行、索引同步）；
  另实测真实冷启动（后端 18:38 重启）boot.log 完整走通挂载生命周期 ——
  0.0.3-beta 的启动竞态修复在实战中验证成功。

## [0.0.3-beta] - 2025-08-29

> **适配 DSH：0.1.1-rc.2**（发布时实测版本）

### 修复（启动可靠性 —— 「跟随 DSH 启动」根治）
- **启动竞态导致看板 404 空白页**：webServer 是异步就绪的服务（listen 绑定 +
  注入 webStartup 依赖链），启动时可能晚于本插件 apply；旧实现用一次性
  `ctx.get('webServer')` 探测，错过即**永远静默禁用看板**（/bot-gateway/ 404、
  设置分区 iframe 空白、重启后偶发不挂载）。改用 `ctx.inject(['webServer'], …)`
  子纤维注册路由 —— 服务出现即挂载；无 inject 能力的宿主退回一次性探测兜底。
- **启动自检日志**：挂载/卸载/挂路由/启动失败写入 `<dsh-home>\bot-gateway\boot.log`
  （后端 stderr 对桌面用户不可见，此前启动失败无从诊断；超 256KB 自动重写）。

### 变更（安装位置迁移 —— 由凌晨的机器事件触发）
- 组合行从 `profiles\web\cordis.patch.yml` 迁至 **`<dsh-home>\cordis.patch.yml`
  机器级补丁层**：DSH Desktop 桌面壳在后端启动失败时会把整个 profiles 目录隔离为
  `profiles.broken-<时间戳>` 并重建（本机 2026-08-29 6:55 与 7:02 各发生一次，
  profile 级行/junction 全部丢失）；机器级补丁不受隔离影响。宿主行改用
  `file:///` 绝对 URL，裸包名经 `<dsh-home>\node_modules\bot-gateway` junction 解析。
- README 7.1 章节重写：机器级补丁层 + 新机器复现三步 + 启动可靠性说明。

## [0.0.2-beta] - 2025-08-29

> **适配 DSH：0.1.1-rc.2**（发布时实测版本）

### 新增
- **GUI 设置入口固化**：网关设置看板注册为 DSH GUI「设置」面板的独立分区
  （「通用」与「模型」之间），浏览器半边经 `settings.section` 客户端插槽接入，
  同源 iframe 内嵌 `/bot-gateway/`（相对路径，宿主端口漂移自动跟随 ——
  不再依赖手记 URL）。新增文件：`client.js`（浏览器半边 bundle，经典脚本 +
  `__ModuleLoader__` CJS 工厂，react/slots 取自 shell 静态种子表，中英双语
  词典）、`client-entry.mjs`（裸包名行的空操作宿主占位，防止插件双实例）；
  `package.json` 增加 `main`/`exports`/`dsh.client` 声明；组合树增加
  `bot-gateway-client` 行 + `node_modules/bot-gateway` junction。

### 修复
- DSH 后端换端口重启后插件偶发未挂载（config 重载竞态）—— bump 入口 `?v`
  即可恢复挂载；GUI 入口固化后此类端口/入口漂移不再影响可达性。

## [0.0.1-beta] - 2025-08-28

> **适配 DSH：0.1.1-rc.2**（发布时实测版本）

首个可用里程碑（beta）。把 5 大 IM 平台接成 DSH 的远程任务入口：
在聊天软件里发消息即可创建任务 / 续聊 / 查进度 / 停止任务，任务在 DSH 会话真实执行，
完成后回复发回聊天软件；Web GUI 侧边栏可全程围观。

### 新增

**平台适配器（5 平台）**
- QQ 个人号：OneBot v11（NapCat），forward-ws 客户端 / reverse-ws 服务器双模式，
  自动学习 selfId、CQ 码解析、@ 触发与群前缀触发
- QQ 官方机器人：q.qq.com WebSocket 网关 + REST 被动回复（msg_seq 递增、5 分钟/5 条窗口）、
  AccessToken 自动刷新（120s 预刷新 + 401 强制）、沙箱环境支持
- Telegram：Bot API long polling（offset 持久化、getUpdates 自动纠正）
- 飞书：长连接模式（自实现 protobuf Frame 编解码 + TLS 心跳）
- 钉钉：Stream 模式（注册 topic、事件路由、回执）

**NapCat 一键安装与托管（三种运行模式）**
- `wsl`（默认，推荐）：把官方 mlikiowa/napcat-docker 镜像导入为 Windows 内置 WSL2
  发行版并全程托管 —— **免安装 Docker Desktop**；本机已有镜像时 docker export 零下载快路径，
  无 Docker 时经 Alpine 构建器从 Docker Hub 直拉镜像层合并（慢路径）
- `docker`：官方镜像 + docker pull/start/stop，崩溃自动重启，Docker Desktop 自动拉起
- `windows`（实验性）：自包含 Node 包（上游缺 DLL，不推荐）
- WSL2 localhost 转发中继不可靠问题的根治：网关直连 WSL 虚拟机 IP（30s 缓存动态解析，
  重连自适应），彻底消除 WS 1006 断连
- docker→wsl 模式迁移：启动时自动停旧容器释放端口

**Web 管理看板（/bot-gateway/）**
- 每平台独立设置页（导航 + hash 路由记忆），分视图部分保存（服务端深合并，
  保存 Telegram 不影响 QQ 配置）
- QQ 官方机器人「扫码绑定」卡片：官方 API 拉取机器人身份（名称/头像）+
  本地渲染「添加到群」二维码
- QQ 个人号扫码登录卡片：NapCat 登录链接本地渲染为二维码（修复中继转发 HTML 的老 bug）、
  快速登录（登录态持久化 + autoLoginAccount 自动回写）
- NapCat 安装进度条（镜像分层/字节级）、启停控制、总览仪表盘（3s 轮询）
- 三层安全防护：Loopback 校验 + Host 端口比对 + CSRF（Sec-Fetch-Site）

**核心能力**
- 任务全生命周期：创建 / 续聊（会话粘滞）/ 进度推送 / 停止 / 超时
- settings.json 持久化 + 运行时热生效（reconfigure：旧适配器卸载 → 新配置装配，
  NapCat 进程不受影响）
- 自包含 QR 生成器（零依赖）：GF(256) Reed-Solomon 纠错（EC-M）、8 掩码惩罚评分选优、
  PNG 编码（Node 内置 zlib）；jsQR 回归测试全绿（含 UTF-8 中文）
- 零 npm 依赖：全部协议手写，仅用 node: 内建与全局 API（WS 服务器、protobuf、PNG、QR）

### 修复（开发过程中定位的关键缺陷）
- QR 格式信息位序（对照 jsQR 解码器逐位验证）与 RS 生成多项式系数错位
- NapCat 新版双协议鉴权（legacy token / hashed sha256(token+".napcat")）自动兼容
- WSL2 localhost 端口转发静默失效 → 虚拟机 IP 直连
- 扫码登录二维码中继把登录链接的说明页 HTML 当图片转发（从未真正可扫）

### 已知限制
- Windows 原生模式依赖的 NapCat.Shell.Windows.Node.zip 缺 crypto.dll/ssl.dll（上游问题）
- QQ 官方机器人被动回复受官方 5 分钟/5 条窗口限制
- wsl 模式要求 Windows 10/11 且启用 WSL2（`wsl --install`）

[0.0.1-beta]: https://example.com/local-repo/tags/v0.0.1-beta
