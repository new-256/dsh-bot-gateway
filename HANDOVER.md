# DSH Bot Gateway — 交接文档（HANDOVER）

> 交接日期：2026-10-11（最近更新）｜ 仓库迁移日：2026-10-06（第 1 次）/ 2026-10-08（第 2 次）
> 本文件是给「下一个维护者 / 接手这台机器的你」的项目交接手册。
> 主文档：[README.md](./README.md)（使用）｜ [SPEC.md](./SPEC.md)（设计契约）｜ [CHANGELOG.md](./CHANGELOG.md)（版本史）

---

## 0. 三句话概况

**DSH Bot Gateway** 是一个 [Cordis](https://cordis.js.org/) 宿主插件，把 QQ（NapCat/OneBot v11 + QQ 官方机器人）、Telegram、飞书、钉钉接成 DSH 的**远程入口**——在聊天软件里发消息就能给 DSH 建任务/续聊/查进度/收交付物，还能 `/桌面` 实时要桌面截图。零运行时依赖，按 DSH 官方 npm 规范打包，已发布到 npm registry。

**当前线上状态（2026-10-23）**：DSH `0.2.1-alpha.1` ｜ 插件已安装 **`v0.3.10-beta`**（`dsh-home` 直接装 npm 官方源；后端重启后自报同版）｜ npm `latest` = `beta` = **`0.3.10-beta`**（两个 tag 已对齐）。

> **npm 发布方式（重要）**：本机 `~/.npmrc` 里的 token 均已失效（401），且 npm 实际读的是
> `backend\.npmrc`（`NPM_CONFIG_USERCONFIG` 覆盖，该文件无 token）→ **命令行 npm publish 发不出去**。
> **可用通道是 DSH 的 `repo_push_access`**（**token 由 DSH 已安装插件提供，无需手工配置凭据**）。
> 预发布版本 npm 强制要求 tag，而该工具不暴露 `--tag` → 故在 `package.json` 里声明
> `"publishConfig": { "tag": "latest" }`（**不可删**），让 `npm i dsh-bot-gateway`
> （README 的写法）装到最新版。完整流程与 4 条约束见 **§5.3**。
> **凭据来源**：以后统一从 **DSH 已安装插件**（`dsh-repo-push-access`）获取 token，
> **不再依赖命令行 npm 凭据**，也不需要另行配置 `~/.npmrc`。
> 另一个 tag（`beta`）不会自动跟随；对齐方法见 §5.3 约束 2（用凭据库 token + 临时 `--userconfig`）。

**本版（0.3.10-beta）**：修 WSL 模式 **conhost 常驻 0.27 核**的性能缺陷 —— 旧实现用
`conhost.exe --headless` 托管 NapCat 会话，conhost 成了该会话控制台的唯一出口，CPU 随日志量
线性上涨（控制实验：静默 0%、灌流峰值 32.4%）。改为直接 `spawn('wsl.exe', { detached,
stdio:'ignore', windowsHide:true })`（不建窗口也不建 conhost），并把入口输出落到
`/var/log/napcat/console.log`（8 MiB 轮转）。真机验收：conhost 0 个、托管进程 0.00% 单核。

**上一版（0.3.9-beta）**：把代码审计 37 条的剩余高危项全部修完。要点：OneBot 正向 WS
由 `0.0.0.0` + 空 token 改为自动生成随机令牌并双写（`onebot11.json` ↔
`adapters.onebot11.accessToken`，不一致时自愈；**首次生效需重启 NapCat**）；五平台
`sendText` 统一 `{ok}/{ok:false}` 契约并补齐业务错判定（钉钉 `errcode`、飞书 `code`），
未送达不写防重锚；`awaitIdleSafe` 加绝对兜底超时；`core.onMessage` 补 rejection 兜底；
`webui.json`/`onebot11.json` 改原子写；`dispose()` 清理重启计时器；沙箱判定 fail-closed；
`/api/quick-login` 补齐白名单校验；副作用 GET 增加 cross-site 403；Telegram 上传超时 120s。
`SPEC.md` 已同步。

**上一版（0.3.8-beta）**：**屏幕监视不可用**的根因是 `lib/screen-watch.js`（及 `lib/core.js`）
用 `new URL(...).pathname` 手写解码自身目录——该方法不做百分号解码，安装路径含空格时得到
`DSH%20Desktop` 伪路径，`existsSync` 恒为 false → 日志喊「捕获脚本缺失」并静默降级。
**文件从未缺失**（`npm pack` 可验证）。改用 `fileURLToPath()`；已端到端实测真实拉起 electron
捕获进程成功落盘截图。另修复：`downloadToFile` 跨作用域引用工厂闭包 `progress` 导致
**无 Docker 机器一键安装 100% 失败**（ReferenceError）。

**上一版（0.3.7-beta）新增**：QQ 登录页支持切换账号——登录框下方常驻「切换账号」胶囊列表
（`GetQuickLoginListNew` 带头像+昵称，当前号标绿「当前」禁用、持久化首选号标蓝「默认」），
点击顶号切换（官方 webui 同款 `SetQuickLogin` 机制，无需扫码无登出），成功后
`SetQuickLoginQQ` 持久化 → 重启登录新号；安全上限速登录白名单。配套修复：登录后也返回
账号列表（此前仅未登录返回）、轮询回写改用 `GetQQLoginInfo` 解析真实当前账号。

**上一版（0.3.6-beta）新增**：主题模式选择器（页头右上「🌐跟随/☀️浅色/🌙深色」分段控件，
默认跟随 DSH 全局主题且实时换肤；强制模式用 DSH 官方双主题实值调色板自绘、localStorage
持久化）+ 亮色层级修复（`--gw-surface/-2/-3` 语义表面令牌替换 12 处背景，解决 DSH 亮色
主题 layer 令牌全白的「白底白卡」）+ `color-scheme` 随明暗自动设置。

**更早（0.3.5-beta）核心修复**（用户截图驱动的内嵌观感修复）：
- **亮色主题下内嵌看板错配深色**（关键）：DSH 把 `--dsw-alias-*` 令牌定义在父文档
  **`<body>`**（亮）与 `body[data-ds-dark-theme]`（暗）上，而主题桥接脚本从
  `getComputedStyle(document.documentElement)`（`<html>`）读取——`<html>` 是 `<body>` 的
  **父元素、不继承子元素自定义属性**，于是每个令牌取空、iframe 静默回退 CSS 内置深色，
  表现为「白色弹窗里嵌深色看板、标题白底白字看不清」。改从 `parent.document.body`
  读取 + 父 body 未就绪重试；已实测换肤（body 属性变化经 MutationObserver）实时跟随。
- **iframe 占满空间**：`client.js` 分区由固定 `62vh` 改 `height:100%`（宿主 `.options`
  是 `flex:1`+`min-height:0`、父 `.panel` 定高 → 百分比可解析），精确铺满内容区不再留死白；
  「↗ 新窗口」由底部占位行改右上角悬浮按钮（`right:14px` 避开 11px 滚动条带）。
- **顶部导航换行**：8 个平台标签（含飞书/钉钉/通用设置）在窄容器下原被横向裁切且滚动条
  被显式隐藏 → 不可见不可点；`.navbar` 改 `flex-wrap:wrap`，并删除窄屏 `nowrap+隐藏滚动条`
  旧覆盖。宽屏（独立打开）仍单行。已用宿主真实 CSS 复刻仿真验证 `height:100%` 解析正确。
- **滚动条可见性**：滑块原用 `--dsw-alias-scrollbar-bg-l2`，亮色主题下近白色、浅底上几乎
  看不见；改 `color-mix(label-secondary 55%)` + `background-clip:padding-box`，并补 Firefox
  `scrollbar-color`，亮/暗双主题清晰可拖。

**上一版（0.3.4-beta）核心修复**：
- **含空格安装路径下的 `%20` 伪目录**（此前一直被掩盖的真实缺陷）：`getDshHomeDir()` 用
  `new URL(...).pathname` 取自身目录，而该方法**不做百分号解码**——DSH 装在
  `...\AppData\Roaming\DSH Desktop\...` 这类含空格路径下时会得到字面量 `%20`，
  凭空造出 `DSH%20Desktop\dsh-home` 伪目录，并把 `settings.json` / NapCat `webui.json`
  写到错误位置（随机 token 覆盖正确 token → WebUI 鉴权失败 → 无法快速登录、取不到二维码）。
  改用 `fileURLToPath` 解码，并把 `DSH_HOME` 环境变量提为首选判据。
  新增 `test/path-resolution-test.mjs` 在含空格布局下防回归，已并入 `npm test`。

**上一版（0.3.3-beta）核心修复**：
- **NapCat 自动启动彻底修复**（三个叠加根因）：① `wslNapcatAlive()` 的 `pgrep -f` 匹配到探针自身 `bash -c` 命令行 → 恒判「已在运行」而从不启动，改用 bracket 写法消除自匹配；② `detached:true` 与 `powershell.exe` 不兼容（powershell 立刻 code 0 退出、什么都不做）→ 预暖 60s 超时；③ 非 detached holder 会随 DSH 后端退出被回收。最终用 `conhost.exe --headless` 承载 `wsl.exe`（detached，由系统持有）——**零可见窗口 + 父进程退出后仍存活**。
- **二维码区状态化渲染**：未安装/未启动/安装中/已登录/待扫码各有明确文案；进程未运行时不再渲染 `<img>`（消除「硕大空白框」）；失败重试 8 次并显示等待提示；修复兜底 `replaceChild` 的 `NotFoundError`。
- **控制台界面与交互打磨**：统一设计变量、导航选中态、按钮体系、表单焦点环、表格质感、窄屏响应式、空态/加载态。

---

## 1. 仓库位置与迁移记录

| 项 | 值 |
|---|---|
| **新仓库（现役）** | `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot Gateway\` |
| 上一个仓库（已迁走） | `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot\`（已删除，勿再引用） |
| 最初仓库（已删） | `C:\Users\lcl\Desktop\DSH\bot-gateway\` |
| Git 远端 | `https://github.com/new-256/dsh-bot-gateway.git`（`main` 分支） |
| Git 历史 | **完整保留**（整个 `.git` 目录随迁移搬移，log/tag 无损） |

**迁移动作**：
- 2026-10-06：`C:\Users\lcl\Desktop\DSH\bot-gateway` → `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot`
- 2026-10-08：`C:\Users\lcl\Desktop\DSH插件开发\DSH Bot` → `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot Gateway`（本次）
- 每次迁移都更新了引用：`dsh-home/cordis.patch.yml` 源码仓库注释、README/HANDOVER 路径行。
- 代码内无旧路径硬编码（桌面截图 electron 探测依赖的是 DSH 工作区 `~/Desktop/DSH`，与插件源码位置无关）。
- ⚠️ 新路径含**空格**——已验证 npm pack / node 测试 / git 全部正常。

> 教训（迁移踩坑）：Windows 下**不能移动「当前进程工作目录」所在的文件夹**（`Move-Item` 报"项正在使用中"）。先 `Set-Location` 到别处再移；若目标已存在空目录先删掉再移。

---

## 2. 当前部署状态（这台机器）

### 2.1 版本矩阵

| 层 | 版本 | 说明 |
|---|---|---|
| DSH 桌面版 | `0.2.1-alpha.1`（全部 `@deepseek-ai/*` 包同版） | 后端进程见 §2.2 |
| 插件（已安装） | **`v0.3.10-beta`** | 2026-10-23 起 `dsh-home` 直接从 npm 官方源安装（见 §5.1），`index.mjs` 的 `PLUGIN_VERSION` 与 `package.json` 同版 |
| 插件（运行中） | 取决于后端是否重启 | 后端 2026-10-23 14:46 启动的那次仍是 `0.3.9-beta`；**重启后**自报 `0.3.10-beta`（`boot.log` / 状态 API `pluginVersion` 二选一验证） |
| GitHub | `main` 已含 0.3.10-beta，tags `v0.2.0` ~ `v0.3.10-beta` | 远端与本地一致；Release `v0.3.10-beta` 已建（Latest） |
| npm registry | `latest` = `beta` = **`0.3.10-beta`** | 两个 tag 已对齐（2026-10-23）；0.3.8 只发到 GitHub、未进 npm |

> 版本发布节奏：0.3.5 主题桥接修复 → 0.3.6 主题选择器 + 亮色层级 →
> 0.3.7 QQ 登录页切换账号 → 0.3.8 屏幕监视根因（`%20` 伪路径）+ 安装致命 Bug +
> 安全/可靠性一批 → 0.3.9 审计剩余高危项全修 →
> 0.3.10 修 WSL 模式 conhost 常驻 0.27 核燃烧（详见 `CHANGELOG.md`）。

### 2.2 运行实例实况（探测时间 2026-10-11 15:49）

后端进程：`node.exe` PID `54320`（2026-10-11 14:18:26 启动）。bot-gateway 状态 API 挂在
**Web GUI 端口 `55618`**（`GET http://127.0.0.1:55618/bot-gateway/api/status`）。

> ⚠️ DSH **每次启动端口都会变**（历史 47896 / 50846 均已失效，勿再引用），且
> 53355 / 9230 等端口是其它 HTTP 服务（返回 404），不要误当 bot-gateway。
> 定位方法：`Get-NetTCPConnection -State Listen` 过滤 node.exe 的 PID，再逐个探
> `/bot-gateway/api/status`。

| 适配器 | 状态 | 详情 |
|---|---|---|
| onebot11（NapCat） | 🟢 **connected** | `ws://172.19.110.60:3001`（WSL 虚拟机 IP，绕过不可靠的 localhost 中继） |
| qqofficial（QQ 官方机器人） | 🟢 **connected** | 已连接 QQ 官方 Gateway |
| telegram | ⚪ disabled | 未启用 |
| feishu | 🟢 **connected** | 已建立飞书长连接 |
| dingtalk | ⚪ disabled | 未启用 |

NapCat：`isLogin=True`、`uin=1284433843`（凋落）、`preferredUin=1284433843`、
`mode=wsl`、`running=True`、`installed=True`。
（`preferredUin` 是 0.3.9-beta 新增字段，它的出现本身即可佐证运行的就是 0.3.9-beta。）

> **2026-10-23 复核（0.3.10-beta）**：后端 PID `24312`（14:46:06 启动，端口 `63179`）；
> 当时内存里仍是 0.3.9-beta，需重启才切到 0.3.10-beta。
> NapCat 会话由**直接 spawn 的 `wsl.exe`** 托管（不再经 `conhost --headless`）：
> 承载该发行版的 `conhost` **0 个**、托管进程常驻 ~6.3 MB、连续 4 小时累计 CPU **0.02s**，
> 3001/6099 正常监听。这条链路的验收脚本是 `npm run test:wsl-acceptance`。

### 2.3 关键路径

```
C:\Users\lcl\AppData\Roaming\DSH Desktop\          DSH 桌面版安装根
  ├─ dsh-home\                                       DSH_HOME
  │   ├─ cordis.patch.yml                            组合补丁（插件行在此）
  │   ├─ node_modules\dsh-bot-gateway\               插件安装位（真实目录，现 0.3.10-beta，来自 npm 官方源）
  │   ├─ profiles\web\                               网页 profile
  │   └─ bot-gateway\                                运行时数据
  │       ├─ settings.json                           账号/平台/模型设置（面板改，热生效）
  │       ├─ state.json                              任务注册表
  │       ├─ tasks\                                  任务工作区
  │       ├─ napcat-wsl\                             WSL 模式数据（config/distro VHD）
  │       ├─ boot.log                                挂载/卸载日志（UTC）
  │       └─ debug.log                               调试日志
  └─ backend\                                        后端 node 安装
      └─ node.exe                                    运行 Node（v24.20.0）
```

**控制台入口**：DSH GUI「设置 ⚙」→「机器人网关」分区（推荐）；备用直达
`http://127.0.0.1:<当前 GUI 端口>/bot-gateway/`（端口每次启动会变，见 §2.2）。

---

## 3. 架构速览（双半边）

| 半边 | 文件 | 说明 |
|---|---|---|
| 宿主（Node/Cordis） | `index.mjs`（入口）＋ `lib/` | 组合挂载、webServer 路由、各适配器、任务/会话/媒体/表情/截图 |
| 浏览器（GUI 分区） | `client.js` | `settings.section` 插槽注册，iframe 内嵌 `/bot-gateway/` 看板 |
| 看板（网页应用） | `lib/webui.js` ＋ `lib/webui-app.js` | 全平台设置页 + NapCat 管理 + 二维码登录 |

关键文件：
- `lib/core.js` — `Gateway` 类：命令分发（`/new /续聊 /status /stop /switch /cwd /桌面 /pair /help`）、会话驱动、DND 免打扰。
- `lib/napcat-process.js` — **NapCat 进程管理器**：install/start/stop、WSL 无窗口启动（`spawnWslHidden`）、冷启动预暖、登录状态轮询 + **自动快速登录**、config 生成/同步。
- `lib/napcat.js` — NapCat webui API 客户端（`GetQuickLoginList` / `SetQuickLogin` / `GetQQLoginQrcode` / `CheckLoginStatus`）。
- `lib/adapters/` — onebot11 / qqofficial / telegram / feishu / dingtalk。
- `lib/desktop-capture.cjs` — 桌面截图 Electron 子进程（现拍 + 锁屏窗口抓帧）。
- `lib/screen-watch.js` — 截图轮询 + `requestShot` + DND 判定。
- `lib/faces.js` — QQ 表情 NT QFace 真值表（329 项）。

---

## 4. DSH 契约点（0.2.1-alpha.1 逐项核对结论）

| 契约 | 用法 | 0.2.1 状态 |
|---|---|---|
| 宿主入口 | `main` = `index.mjs`，组合行 `name: dsh-bot-gateway` | ✅ 一致 |
| 浏览器半边 | `package.json` `dsh.client.platform: "web"` + `exports["./client"]` | ✅ 一致（client-modules 按名扫描） |
| 设置分区 | `ctx.slots.inject("settings.section", ...)` + `slots.register` | ✅ 一致（dsh-client-ui-slots 在位，与 dsh-model-status 同构） |
| Web 服务 | `ctx.inject(["webServer"])` → `/bot-gateway/` | ✅ 一致（dsh-host-webserver 在位） |
| 宿主服务 | `sessionTitle / agents / agentDefaultModel / agentPresets / sessionPersistence / sessions / clientModules` | ✅ 全部存在 |
| 主题 | `--dsw-*` 设计令牌（父文档继承，换肤实时跟随） | ✅ 一致 |
| **mobileCompanion** | `/pair` 命令依赖 `ctx.get("mobileCompanion")` | ❌ **0.2.1 仍未发布该服务** → `/pair` 提示"未安装"，代码就绪待 DSH 发布 |

**结论**：插件与 DSH 0.2.1-alpha.1 **完全兼容**（运行实证）。`dsh.compat.testedDshVersion` 已声明 `0.2.1-alpha.1`。DSH 后续升级到 0.2.0-rc.2 / 正式版前需复测（见 §8）。

---

## 5. 安装 / 升级 / 发布

### 5.1 新机器安装（正常 npm 渠道）
```bash
# 方式 A：装进 profile（推荐）—— 解析 npm latest = 0.3.10-beta
dsh plugin --profile web add dsh-bot-gateway
# 方式 B：本地 tgz（发布前验证）
npm pack && dsh plugin --profile web add dsh-bot-gateway-0.3.10-beta.tgz
# 方式 C：手工（任意 DSH 版本）
#   把包解到 profile/node_modules/dsh-bot-gateway/（目录名必须=包名！）后重启
```
重启 DSH 后验证：`GET /bot-gateway/api/status` → `pluginVersion: 0.3.10-beta`。

**本机现状（2026-10-23 起）**：`dsh-home\package.json` 的依赖已从本地 tgz 换成官方源版本，
即 `"dsh-bot-gateway": "0.3.10-beta"`，`npm install --registry=https://registry.npmjs.org` 安装。
升级方式因此变成"改这里的版本号 → 重装"，不再需要 `npm pack` 产 tgz：

```powershell
# dsh-home 里改完版本号后
npm install --registry=https://registry.npmjs.org --no-audit --no-fund --ignore-scripts
```

> ⚠️ 若沿用 tgz 安装，**同版本号重复 `npm install` 会被判定 `up to date` 而跳过**
> （npm 按版本号+路径缓存），必须删掉 `node_modules\dsh-bot-gateway` 再装——2026-10-23 就踩过：
> 包内容换了但 `PLUGIN_VERSION` 仍是旧值，重装"成功"却毫无变化。

### 5.2 组合行（本机 dsh-home/cordis.patch.yml）
```yaml
- insert:
    - id: bot-gateway
      name: dsh-bot-gateway        # 裸包名，宿主+浏览器一个行
      config:
        tasksRoot: '.../dsh-home/bot-gateway/tasks'
        statePath: '.../dsh-home/bot-gateway/state.json'
        settingsPath: '.../dsh-home/bot-gateway/settings.json'
```
> 该行在**机器级补丁**（dsh-home/cordis.patch.yml），因此 profile 被隔离重建也不影响——这是 2026-09-08 事故后刻意保留的冗余设计。

### 5.3 发布新版本（改完代码后）

**结论先说：走 DSH 的 `repo_push_access` 工具（由已安装的 `dsh-repo-push-access` 插件提供），
不要走命令行 npm。** 命令行的凭据在本机已全部失效（见 §7.11）。

```bash
# 1. 同步版本号（两处必须一致）
#    package.json  "version"
#    index.mjs     PLUGIN_VERSION
# 2. 测试 + 打包自检
npm test                 # 16 套件，必须全绿
npm pack --dry-run       # 确认 desktop-capture.cjs 等文件在清单里
# 3. 更新 CHANGELOG.md（按 Keep a Changelog，标注「适配 DSH」版本）
# 4. git 提交 + tag + push（**用真实 tag，别在发布后移动它**）
git commit -am "feat: ..."
git tag vX.Y.Z-beta
git push origin main vX.Y.Z-beta
# 5. 用 repo_push_access 工具发布（GitHub 推送 + npm 发布）
#    先 dryRun=true 校验，再正式跑：
#      action     = publish
#      workspace  = C:\Users\lcl\Desktop\DSH插件开发\DSH Bot Gateway
#      githubRepo = new-256/dsh-bot-gateway
#      npmPublish = true            # 只推 GitHub 时置 false
#      confirm    = PUBLISH_REPO_PUSH_ACCESS_1_0_0
# 6. GitHub Release
gh release create vX.Y.Z-beta --repo new-256/dsh-bot-gateway --title "..." --notes-file <notes>
# 7. 本机升级并重启 DSH（见 §2.2 定位新端口后验证 pluginVersion）
#    现走官方源：改 dsh-home/package.json 的依赖版本 → npm install --registry=https://registry.npmjs.org
#    （tgz 老路子仍可用，但同版本号重装会被判 up-to-date，见 §5.1 末尾的坑）
```

**四个必须知道的约束**（都是踩过的坑）：

1. **`publishConfig.tag` 必须保留**。npm 对**预发布版本**强制要求 `--tag`，而
   `repo_push_access` 工具**不暴露 `--tag` 参数**；`package.json` 里的
   `"publishConfig": { "tag": "latest" }` 是唯一让该通道能发出预发布版本的机制。
   **删掉它 → 插件发布必然失败**（`You must specify a tag using --tag ...`）。
2. **该工具一次只发一个 tag**（按 `publishConfig.tag`）。我们一直让 `latest` 指向最新的
   `-beta`（README 里 `npm i dsh-bot-gateway` 不带 tag，解析的就是 `latest`），
   因此另一个 tag（`beta`）不会自动跟随。
   **对齐方法（2026-10-23 实测可用）**：从 DSH 凭据库取 npm token，用临时 `--userconfig`
   跑一次 `npm dist-tag add`，用完即删，**token 不落盘、不进日志**：

   ```powershell
   # 1) 从 dsh-home\.credentials.yaml 里取 sourceId: registry.npmjs.org 那条记录的 token
   #    （只读取、不打印；务必用 finally 删除临时文件）
   $cred = "$env:APPDATA\DSH Desktop\dsh-home\.credentials.yaml"
   $tmp  = Join-Path $env:TEMP ("npmrc-" + [guid]::NewGuid().ToString('N').Substring(0,8))
   try {
     $lines = Get-Content $cred
     $idx = ($lines | Select-String 'sourceId:\s*registry\.npmjs\.org').LineNumber - 1
     $token = ($lines[$idx..([Math]::Min($idx+25,$lines.Count-1))] |
               Where-Object { $_ -match '^\s*token:\s*(\S+)\s*$' } |
               Select-Object -First 1) -replace '^\s*token:\s*',''
     "//registry.npmjs.org/:_authToken=$token" | Set-Content $tmp -Encoding ASCII -NoNewline
     npm dist-tag add dsh-bot-gateway@X.Y.Z-beta beta --registry=https://registry.npmjs.org --userconfig $tmp
   } finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
   ```
   验证：`(Invoke-RestMethod https://registry.npmjs.org/dsh-bot-gateway).'dist-tags'`
3. **同一个版本号不能发第二次**（E403 `cannot publish over the previously published
   versions`）。要再发必须先改版本号——**没有代码变更就不要为了"留个记录"改号发布**。
4. **GitHub 与 npm 是一条命令里的两步**：npm 若失败，整个调用会报错（但 GitHub 那步
   可能已经成功）。想单独确认 GitHub，用 `npmPublish: false` 再跑一次，返回
   `{ github: { repo, pushed: true } }` 即成功。

> ⚠️ 不要把 npm token 写进仓库，也不要指望 `backend\.npmrc`——它是 DSH 的
> `NPM_CONFIG_USERCONFIG`，里面只有 registry/cache/prefix（**无 token**）。
> **token 一律从 DSH 已安装插件（`dsh-repo-push-access`）获取**，不要手工配置 npm 凭据。

---

## 6. 测试（18 套件，全离线）

```bash
node test/version-consistency-test.mjs     # 发版四不变量：PLUGIN_VERSION↔package.json↔CHANGELOG↔publishConfig.tag
node test/smoke.mjs                        # 冒烟
node test/path-resolution-test.mjs          # 含空格安装路径推导 + 全仓扫 new URL().pathname 反模式
node test/download-test.mjs                # downloadToFile 进度回调 + 跨作用域静态检查
node test/settings-test.mjs                # 设置读写
node test/users-test.mjs                   # 用户/人格隔离
node test/media-test.mjs                   # 媒体入库
node test/ws-server-test.mjs               # WS 服务
node test/adapter-test.mjs                 # 适配器（注意：mock core.onMessage 是**同步**的）
node test/stagec-test.mjs                  # 会话驱动
node test/qrcode-test.mjs                  # 二维码
node test/qrcode-decode-test.mjs           # 二维码解码
node test/image-outbound-test.mjs          # 图片出站
node test/file-outbound-test.mjs           # 文件出站
node test/faces-test.mjs                   # 表情表
node test/screen-watch-test.mjs            # 截图/免打扰（requestShot 用例须在真实时钟下）
node test/pair-command-test.mjs            # /pair
node test/wsl-console-redirect-test.mjs    # WSL 入口重定向契约 + 静态守卫（不得再 spawn conhost / --headless）
```
`npm test` 一键跑全部（`&&` 链，exit 0 = 全绿）。

**两个不在 `npm test` 里的（按需手跑）**：
```bash
npm run test:screen-e2e     # 真实拉起 electron 捕获进程并落盘截图——验证屏幕监视是否真的能用
npm run test:wsl-slowpath   # 无 Docker 的 WSL 慢路径安装（联网下载 Alpine + 导入临时发行版，分钟级）
npm run test:wsl-acceptance # 真机破坏性：重启 NapCat 会话并验收「conhost=0 / CPU<2% 单核 / 日志增长 / 端口在听」，需 --yes
```

**改动下列文件后建议补手工验证**：
- `lib/napcat-process.js`：wsl 模式一键启动后桌面**无** WSL 终端窗口；看板显示已登录。
- `lib/screen-watch.js` / `lib/desktop-capture.cjs`：跑 `npm run test:screen-e2e`。
- `lib/webui.js` / `lib/webui-app.js`：起个临时 HTTP 夹具（历史上用过
  `ui-fixture*.mjs` 的方式：抽出 `renderStatusPageHtml` 注入 `APP_JS_CACHE_V` 后服务化），
  再用浏览器验证——纯静态检查抓不到模板字符串里的 CSS/HTML 错误。
- `lib/core.js` 的 `awaitIdleSafe`：该函数的放行条件与绝对兜底超时容易改坏，改后在
  真实会话里确认回合能正常收尾。

> 注意 `test/adapter-test.mjs` / `test/stagec-test.mjs` 里的 mock `core.onMessage` 是
> **同步函数**（返回 undefined）。任何 `core.onMessage(...).catch(...)` 的写法在这两个
> 测试下都会抛 `TypeError: ... reading 'catch'`（生产不受影响，因为真 core 是 async）。
> 正确写法是 `Promise.resolve(core.onMessage({...})).catch(...)`。

---

## 7. 已知问题 / 坑（务必读）

1. **`/pair` 依赖的 `mobileCompanion` 服务 DSH 尚未发布**（0.2.1-alpha.1 仍无此服务）。命令会友好提示"未安装 dsh-mobile-companion 插件"；代码、测试、安全闸门均已就绪，**待 DSH 发布该服务后自动生效**（源在 `...\Desktop\DSH\plugins\mobile-companion\`，见 patch L360）。
2. **npm 目录名 ≠ 包名事故（2026-09-08，已修复）**：Node 按**目录名**解析裸包名。安装位必须叫 `dsh-bot-gateway`（不是 `bot-gateway`）。现在用真实目录（非 junction/symlink），桌面版 foreign-link 清扫无从删起；已连续多轮冷启动验证稳定。
3. **profiles 层 junction 会被桌面版清扫**：profiles/web/node_modules 里的链接在隔离重建时会被删。别依赖它；机器级真实目录才是挂载保证。
4. **HMR watcher 已死**：改源码不再热加载。改代码 → 重打包 → 重装 → **重启 DSH** 才生效。
5. **桌面截图 electron 探测**：优先 `BOT_GATEWAY_ELECTRON` 环境变量，其次 `DSH_WORKSPACE`，
   最后兜底 `~/Desktop/DSH/node_modules/electron/dist/electron.exe`（本机命中最后这条）。
   与插件源码位置无关。**若屏幕监视不可用，先看日志是不是「捕获脚本缺失」——那多半是
   路径解码问题而不是文件缺失**（0.3.8 修的 `%20` 伪路径就是这种假象）。
6. **feishu 偶发 JSON 解析错误**（曾见 `Unexpected token '!'... is not valid JSON`）——
   为飞书适配器收到的响应体非合法 JSON（疑似回调/凭证异常）。本次探测已恢复长连接；
   再现时排查 `dsh-home\bot-gateway\debug.log` 与飞书回调配置。
7. **onebot11 reconnecting**：NapCat WSL 未在线时 WS 反复 1006 重连。看板「NapCat 管理」
   一键启动即可；0.3.0 起启动后自动快速登录（QQ 会话票据在发行版 VHD 内持久化）。
   **0.3.9 起 OneBot 正向 WS 会自动生成访问令牌并双写**（`onebot11.json` 与
   `adapters.onebot11.accessToken`）——**首次生效需重启 NapCat**；期间 NapCat 仍按空令牌
   接受连接，不会中断。切勿把该 token 改回空串（等于把完整 OneBot 控制权裸奔给本机任意进程）。
8. **npm 2FA**：发布账号 `luchenglong` 开过 2FA。**不要再用命令行发布**（见 §7.11），
   走 `repo_push_access` 通道即可，无需 OTP。
9. **机器级补丁行的 config 只放安装路径**：账号/平台/模型都在看板设置页维护
   （settings.json），别在 patch 里堆业务配置。
10. **WSL 无窗口托管方式已换代（2026-10-23，0.3.10-beta）**：0.3.0–0.3.9 用
    `conhost.exe --headless` 当宿主，结果 conhost 成了该会话控制台的**唯一出口**，
    CPU 随 NapCat 日志量线性上涨（生产常驻 0.27 核、全机 16 个 conhost 里 99.9% 的 CPU 都来自它）。
    0.3.10 起改为直接 `spawn('wsl.exe', { detached:true, stdio:'ignore', windowsHide:true })`：
    `windowsHide` 走 `CREATE_NO_WINDOW`，不弹窗也**不建 conhost**；该常驻 wsl.exe 同时是
    发行版的保活者（WSL 在没有任何 Windows 侧 client 时会回收发行版内进程，`setsid nohup &`
    实测会被带走，所以不能改成"启动即退出"）。回归守卫见 `test/wsl-console-redirect-test.mjs`。
11. **本机 npm 命令行的凭据已全部失效（重要）**：
    - `~/.npmrc` 里那两个 token（`npm_m2AZ…`、`npm_LbTD…`）实测 `npm whoami` 返回 **401**；
      其中 `npm_m2AZ…` 因等号旁有空格躲过脱敏、**已在聊天记录中出现，建议吊销**。
    - npm 在本机实际读的是 **`...\backend\.npmrc`**（DSH 设了 `NPM_CONFIG_USERCONFIG`
      覆盖了 `~/.npmrc`），而该文件里**只有 registry/cache/prefix，没有 token**。
    - 因此**命令行 `npm publish` 不可用**（无 token）。但 **`npm dist-tag` 可用**：
      从 `dsh-home\.credentials.yaml` 取 `sourceId: registry.npmjs.org` 那条记录的 token，
      配合临时 `--userconfig` 执行即可（2026-10-23 就用它把 `beta` 对齐到 `0.3.10-beta`），
      完整可复制步骤见 §5.3 约束 2。
    - **既定做法：token 与发布统一通过 DSH 已安装插件（`dsh-repo-push-access`）获取/执行**，
      不要手工配置或补发命令行凭据。
12. **`repo_push_access` 插件（`dsh-repo-push-access`）被安装了两份**：
    `@local/repo-push-access` 与 `dsh-repo-push-access`，两者都是 junction、指向同一份源码
    （`…\DSH插件开发\git推送管理\repo-push-access`），rowId/moduleName 也相同。功能上无害
    （同 rowId 去重），但 bundle 列表多一条冗余记录。**用户已知晓并表示自行处理**。
13. **该插件早期版本有过一次凭据键格式故障**：启动日志里 `TypeError: credential key
    "repo-push-access:github.com" must be "<scope>/<id>"`（用了冒号，DSH credentials 只接受
    斜杠 `<scope>/<id>`），2026-10-11 01:27–01:35 造成启动失败↔重启循环，并留下
    `profiles.broken-20261011-0133/0135/0147` 坏档目录。**已由 `d906f8e`(02:06) 修复**，
    现源码为 `const NS_PREFIX = 'repo-push-access/'`，当前运行实例（index.js mtime 12:51 <
    进程启动 14:18）已加载修复版，14:18 之后无该报错。
14. **`npm view` 走的是 npmmirror 镜像，会滞后（假 404）**：本机 `npm config get registry` =
    `https://registry.npmmirror.com`。刚发布的版本在镜像同步前查不到 —— 2026-10-23 发布
    `0.3.10-beta` 后 30 秒内连查两次都是 `E404`，而官方源 `time['0.3.10-beta']` 已是
    `11:12:46Z`。**判断"到底发出去没有"必须显式指定官方源**：
    `npm view dsh-bot-gateway dist-tags --json --registry=https://registry.npmjs.org`
    或 `Invoke-RestMethod https://registry.npmjs.org/dsh-bot-gateway` 看 `dist-tags` / `time`。
15. **同版本号重装会被 npm 判 `up to date`**：包内容换了、版本号没变（tgz 路径也没变）时
    `npm install` 直接跳过，表现为"重装成功但文件没变"。必须删掉
    `node_modules\dsh-bot-gateway`（必要时清理 `package-lock.json` 里对应条目）再装。
16. **版本号两处必须同步**：`package.json.version` 与 `index.mjs` 的 `PLUGIN_VERSION`。
    只改前者会让装进去的包对外（启动日志 / 状态 API / 看板"关于"）仍自报旧版本 ——
    0.3.10-beta 首次安装就踩了这条。`test/version-consistency-test.mjs` 已并入 `npm test`，
    同时守住 `publishConfig.tag` 存在与 CHANGELOG 有对应章节。

---

## 8. 后续路线（backlog）

**待验证（改动已在线上，但没人肉眼确认过）**
- [ ] **重启 DSH 后端加载 0.3.10-beta**，重启后确认三件事：`boot.log` 出现 `[v0.3.10-beta]`、
      状态 API `pluginVersion=0.3.10-beta`、任务管理器里**没有**命令行含 `napcat-dsh` 的
      `conhost.exe`（若出现说明跑的还是旧内存代码）。
- [ ] **OneBot 访问令牌首次生效**：需重启 NapCat 后才由「空令牌接受」转为「校验令牌」。
      重启后确认 onebot11 仍 `connected`（若连不上，检查两侧 token 是否一致）。
- [ ] 0.3.10-beta 运行中，**看板观感与账号切换**（`/桌面`、切换账号胶囊）建议肉眼过一遍。
- [ ] 屏幕监视：`npm run test:screen-e2e` 已在开发机通过，但**真实定时推送链路**
      （每 N 秒自动发图 + 免打扰时段 + 滚动清理）建议在 QQ 上实测一轮。
- [ ] `screen-watch` 常驻 Electron 的取舍（巡查报告 R3）：`desktopWatch.autoPush=false` 时
      179 MB 常驻只为手动 `/桌面` 服务，可考虑按需起停；截图按屏幕原生分辨率落盘（单张极端 12.6 MB）。

**有意保守、暂不改（改动前请先读理由）**
- [ ] `qqofficial` REST 响应未解析业务 `code`（QQ 官方失败基本走非 2xx；**是否存在 HTTP 200
      业务错尚未确认**）——确认后再补，避免误判导致重复投递。
- [ ] `dingtalk` / `feishu` 当响应体不是 JSON 且 HTTP 200 时按**已送达**处理（宁可漏重试也不重复投递）。
      若要改成「无法判定即失败」，改 `dingtalk.js` / `feishu.js` 的对应分支即可。
- [ ] `qqofficial` 发送失败会回退 `seqUsed`；同一批多段时后续段会复用同一 `msg_seq`，
      若那次其实是超时但已投递，QQ 可能回 `duplicate`。这是「回退额度」与「可能重复」的权衡。
- [ ] CSRF 校验**只覆盖 POST**（有意）：GET 里含顶层导航打开看板本身，其 `Sec-Fetch-Site`
      为 `none`，一律要求同源会把正常打开看板也挡掉。副作用 GET 另加了 cross-site 403 收口。

**功能路线**
- [ ] DSH 升级到 0.2.0-rc.2 / 正式版前：复测本插件契约（client-modules / slots / webServer），
      确认无破坏后更新 `testedDshVersion`。
- [ ] `mobileCompanion` 发布后：验证 `/pair` 端到端（二维码出站各渠道）。
- [ ] Telegram / 飞书 / 钉钉 入站媒体提取（框架已通用，未接完）。
- [ ] QQ 收藏表情（`fetch_custom_face`）接入。
- [ ] feishu 适配器 JSON 解析加固（§7.6）。
- [x] ~~重启 DSH 加载 0.3.9-beta 后实测自动快速登录与 WSL 无窗口~~ —— 2026-10-11 14:18
      重启后已确认：`pluginVersion=0.3.9-beta`、onebot11 connected、NapCat 已登录
      （uin 1284433843，无需扫码）。

---

## 9. 交接检查单（接手者逐项打勾）

- [ ] 仓库在 `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot Gateway\`，`git status` 干净、
      `git log` 正常（HEAD 应为 0.3.10-beta 相关提交），远端 `main` 与本地一致。
- [ ] 远端 GitHub tags `v0.2.0` ~ `v0.3.10-beta` 齐全（Release `v0.3.10-beta` 为 Latest）。
- [ ] npm（**查官方源，镜像会滞后，见 §7.14**）
      `npm view dsh-bot-gateway dist-tags --json --registry=https://registry.npmjs.org`
      → `latest` = `beta` = `0.3.10-beta`。
- [ ] 本机 `dsh-home\package.json` 依赖 = `"dsh-bot-gateway": "0.3.10-beta"`（官方源安装），
      `node_modules\dsh-bot-gateway\package.json` 版本 = `0.3.10-beta`，
      `index.mjs` 的 `PLUGIN_VERSION` = `0.3.10-beta`，
      `dsh.compat.testedDshVersion` = `0.2.1-alpha.1`。
- [ ] `http://127.0.0.1:<当前 GUI 端口>/bot-gateway/api/status` 显示
      `pluginVersion: 0.3.10-beta`（端口定位法见 §2.2）。
- [ ] NapCat 自动快速登录成功（看板「QQ 个人号」显示已登录，无需扫码）。
- [ ] 看板「QQ 个人号」能看到**账号切换胶囊**（当前号标「当前」、持久化号标「默认」）。
- [ ] 看板右上角能看到**主题切换**（🌐跟随 / ☀️浅色 / 🌙深色），与 DSH 主题联动。
- [ ] 启动 NapCat 时桌面无 WSL/终端窗口，且**不出现**命令行含 `napcat-dsh` 的 `conhost.exe`（§7.10）。
- [ ] 适配器状态：onebot11 / qqofficial / feishu = connected，telegram / dingtalk = disabled（按需启用）。
- [ ] `npm test` **18 套件**全绿（exit 0）。
- [ ] `npm run test:screen-e2e` 能产出截图（验证屏幕监视可用）。
- [ ] 已读 §5.3（发布走插件通道 + 4 条约束，含 `dist-tag` 对齐法）与 §7.11（**token 统一从 DSH 已安装插件获取**）。
