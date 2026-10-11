# DSH Bot Gateway — 交接文档（HANDOVER）

> 交接日期：2026-10-08 ｜ 仓库迁移日：2026-10-06（第 1 次）/ 2026-10-08（第 2 次）
> 本文件是给「下一个维护者 / 接手这台机器的你」的项目交接手册。
> 主文档：[README.md](./README.md)（使用）｜ [SPEC.md](./SPEC.md)（设计契约）｜ [CHANGELOG.md](./CHANGELOG.md)（版本史）

---

## 0. 三句话概况

**DSH Bot Gateway** 是一个 [Cordis](https://cordis.js.org/) 宿主插件，把 QQ（NapCat/OneBot v11 + QQ 官方机器人）、Telegram、飞书、钉钉接成 DSH 的**远程入口**——在聊天软件里发消息就能给 DSH 建任务/续聊/查进度/收交付物，还能 `/桌面` 实时要桌面截图。零运行时依赖，按 DSH 官方 npm 规范打包，已发布到 npm registry。

**当前线上状态**：DSH `0.2.1-alpha.1` ｜ 插件运行中 `v0.3.7-beta`（已本地重装 `v0.3.9-beta`，**待重启生效**）｜ npm `latest` = **`0.3.9-beta`**（已在 registry 可装）、`beta` = `0.3.7-beta`（**滞后**）。

> **npm 发布方式（重要）**：本机 `~/.npmrc` 里的 token 均已失效，且 npm 实际读的是
> `backend\.npmrc`（`NPM_CONFIG_USERCONFIG` 覆盖，该文件无 token）。**可用通道是 DSH 的
> `repo_push_access`**（凭据在 DSH credential storage，账号 `luchenglong`，`action:publish`）。
> 预发布版本 npm 强制要求 tag，而该工具不暴露 `--tag` → 故在 `package.json` 里声明
> `"publishConfig": { "tag": "latest" }`，让 `npm i dsh-bot-gateway`（README 的写法）装到最新版。
> **若要让 `@beta` 也指向最新版**，需在有效 token 下执行一次：
> `npm dist-tag add dsh-bot-gateway@0.3.9-beta beta`。

**本版（0.3.9-beta）**：把代码审计 37 条的剩余高危项全部修完。要点：OneBot 正向 WS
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

**本版（0.3.6-beta）新增**：主题模式选择器（页头右上「🌐跟随/☀️浅色/🌙深色」分段控件，
默认跟随 DSH 全局主题且实时换肤；强制模式用 DSH 官方双主题实值调色板自绘、localStorage
持久化）+ 亮色层级修复（`--gw-surface/-2/-3` 语义表面令牌替换 12 处背景，解决 DSH 亮色
主题 layer 令牌全白的「白底白卡」）+ `color-scheme` 随明暗自动设置。

**本版（0.3.5-beta）核心修复**（用户截图驱动的内嵌观感修复）：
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
| DSH 桌面版 | `0.2.1-alpha.1`（全部 `@deepseek-ai/*` 包同版） | 运行中后端 PID 见下 |
| 插件（运行中） | `v0.3.6-beta` | 状态 API 实测 `pluginVersion=0.3.6-beta`（用户已重启过一次，主题选择器已生效） |
| 插件（已安装待生效） | `v0.3.7-beta` | 已装进 `dsh-home\node_modules\dsh-bot-gateway\`，**需再重启一次 DSH 生效**（QQ 切换账号） |
| npm registry | `latest` = `0.3.7-beta`，`beta` = `0.3.7-beta` | 0.2.0 ~ 0.3.7 均已发布 |

### 2.2 运行实例实况（探测时间 2026-10-10 01:4x）

后端进程：`node.exe` PID `20292`（`...\backend\dsh\...`），bot-gateway 状态 API 挂在
**Web GUI 端口 50846**（`GET http://127.0.0.1:50846/bot-gateway/api/status`）。注意 DSH
**每次启动端口都会变**（旧 47896/52070 均已失效，勿再引用）；53355/9230 是其它 HTTP 服务
（返回 404），不要误当 bot-gateway。定位方法：`Get-NetTCPConnection -State Listen` 过滤
node.exe 的 PID，再逐个探 `/bot-gateway/api/status`。

| 适配器 | 状态 | 详情 |
|---|---|---|
| onebot11（NapCat） | 🔴 **reconnecting** | `连接断开 (code: 1006)，准备重连...` —— NapCat WSL 侧未在线（distro `napcat-dsh`，WS 端口 3001）。看板「NapCat 管理」一键启动后应恢复；0.3.0 起启动后自动快速登录 |
| qqofficial（QQ 官方机器人） | 🟢 **connected** | 已连接 QQ 官方 Gateway，可用 |
| telegram | ⚪ disabled | 未启用 |
| feishu | 🟢 **connected** | 已建立飞书长连接（此前偶发 JSON 解析错误已恢复；若再现见 §7.6） |
| dingtalk | ⚪ disabled | 未启用 |

### 2.3 关键路径

```
C:\Users\lcl\AppData\Roaming\DSH Desktop\          DSH 桌面版安装根
  ├─ dsh-home\                                       DSH_HOME
  │   ├─ cordis.patch.yml                            组合补丁（插件行在此）
  │   ├─ node_modules\dsh-bot-gateway\               插件安装位（真实目录，0.3.0-beta）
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

**控制台入口**：DSH GUI「设置 ⚙」→「机器人网关」分区（推荐）；备用直达 `http://127.0.0.1:47896/bot-gateway/`。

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
# 方式 A：装进 profile（推荐）
dsh plugin --profile web add dsh-bot-gateway      # 解析 npm latest = 0.3.0-beta
# 方式 B：本地 tgz（发布前验证）
dsh plugin --profile web add dsh-bot-gateway-0.3.0-beta.tgz
# 方式 C：手工（任意 DSH 版本）
#   把包解到 profile/node_modules/dsh-bot-gateway/（目录名必须=包名！）后重启
```
重启 DSH 后验证：`GET /bot-gateway/api/status` → `pluginVersion: 0.3.0-beta`。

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
```bash
# 1. 同步版本：package.json version 与 index.mjs PLUGIN_VERSION（如 0.3.1-beta）
# 2. 测试：npm test（14 套件） ｜ 打包：npm pack
# 3. git 提交 + tag + push
git commit -am "feat: ..." && git tag v0.3.1-beta && git push origin main v0.3.1-beta
# 4. npm 发布（需免 2FA 的发布 token，写入临时 npmrc，用完即删）
npm publish --tag beta --registry=https://registry.npmjs.org/ --userconfig=<临时npmrc>
npm dist-tag add dsh-bot-gateway@0.3.1-beta latest --registry=... --userconfig=<临时npmrc>
# 5. GitHub Release（gh 已认证）
gh release create v0.3.1-beta --repo new-256/dsh-bot-gateway --title "..." --notes-file <notes>
# 6. 本机重装（真实目录，junction 镜像自动跟随）
#    npm pack → 解包覆盖 dsh-home/node_modules/dsh-bot-gateway/ → 重启 DSH
```
> ⚠️ npm token 不要写进仓库/backend .npmrc（后者是 npmmirror 镜像配置，含 electron_mirror）。发布用 `--registry=https://registry.npmjs.org/` + 临时 userconfig。

---

## 6. 测试（14 套件，全离线）

```bash
node test/smoke.mjs                        # 冒烟
node test/settings-test.mjs                # 设置读写
node test/users-test.mjs                   # 用户/人格隔离
node test/media-test.mjs                   # 媒体入库
node test/ws-server-test.mjs               # WS 服务
node test/adapter-test.mjs                 # 适配器
node test/stagec-test.mjs                  # 会话驱动
node test/qrcode-test.mjs                  # 二维码
node test/qrcode-decode-test.mjs           # 二维码解码
node test/image-outbound-test.mjs          # 图片出站
node test/file-outbound-test.mjs           # 文件出站
node test/faces-test.mjs                   # 表情表
node test/screen-watch-test.mjs            # 截图/免打扰（注意：requestShot 用例须在真实时钟下）
node test/pair-command-test.mjs            # /pair
```
`npm test` 一键跑全部。jsQR 1.4.0（二维码解码测试依赖）按需下载到 `test/jsQR.cjs`（已 gitignore）。
NapCat 进程管理（`lib/napcat-process.js`）目前无独立测试套件——改动它后建议手工验证：
1. wsl 模式一键启动后桌面**无** WSL 终端窗口；
2. 看板「NapCat 管理」显示已登录（或自动快速登录后转为已登录）。

---

## 7. 已知问题 / 坑（务必读）

1. **`/pair` 依赖的 `mobileCompanion` 服务 DSH 尚未发布**（0.2.1-alpha.1 仍无此服务）。命令会友好提示"未安装 dsh-mobile-companion 插件"；代码、测试、安全闸门均已就绪，**待 DSH 发布该服务后自动生效**（源在 `...\Desktop\DSH\plugins\mobile-companion\`，见 patch L360）。
2. **npm 目录名 ≠ 包名事故（2026-09-08，已修复）**：Node 按**目录名**解析裸包名。安装位必须叫 `dsh-bot-gateway`（不是 `bot-gateway`）。现在用真实目录（非 junction/symlink），桌面版 foreign-link 清扫无从删起；已连续多轮冷启动验证稳定。
3. **profiles 层 junction 会被桌面版清扫**：profiles/web/node_modules 里的链接在隔离重建时会被删。别依赖它；机器级真实目录才是挂载保证。
4. **HMR watcher 已死**：改源码不再热加载。改代码 → 重打包 → 重装 → **重启 DSH** 才生效。
5. **桌面截图 electron 探测**：优先 `BOT_GATEWAY_ELECTRON` 环境变量，其次 `DSH_WORKSPACE`（默认 `~/Desktop/DSH`）。与插件源码位置无关。
6. **feishu 偶发 JSON 解析错误**（曾见 `Unexpected token '!'... is not valid JSON`）——为飞书适配器收到的响应体非合法 JSON（疑似回调/凭证异常）。本次探测已恢复长连接；再现时排查 `dsh-home\bot-gateway\debug.log` 与飞书回调配置。
7. **onebot11 reconnecting**：NapCat WSL 未在线时 WS 反复 1006 重连。看板「NapCat 管理」一键启动即可；0.3.0 起启动后自动快速登录（QQ 会话票据在发行版 VHD 内持久化，电脑重启不清空）。
8. **npm 2FA**：发布账号（luchenglong）开过 2FA，用免 2FA 粒度 token 或 OTP。token 曾在聊天明文出现，**建议已轮换**。
9. **机器级补丁行的 config 只放安装路径**：账号/平台/模型都在看板设置页维护（settings.json），别在 patch 里堆业务配置。
10. **WSL 无窗口依赖 powershell.exe 包裹**：`spawnWslHidden` 用 `powershell.exe -WindowStyle Hidden` 启动 wsl.exe（实测零控制台窗口）。若目标机无 powershell.exe 将失败——Windows 全系自带，无虞。

---

## 8. 后续路线（backlog）

- [ ] DSH 升级到 0.2.0-rc.2 / 正式版（npm latest）前：复测本插件契约（client-modules / slots / webServer），确认无破坏后更新 `testedDshVersion`。
- [ ] `mobileCompanion` 发布后：验证 `/pair` 端到端（二维码出站各渠道）。
- [ ] 重启 DSH 加载 0.3.0-beta 后：实测「自动快速登录」（重启后 NapCat 不弹扫码）与「WSL 无窗口」两项。
- [ ] Telegram / 飞书 / 钉钉 入站媒体提取（框架已通用，未接完）。
- [ ] QQ 收藏表情（`fetch_custom_face`）接入。
- [ ] feishu 适配器 JSON 解析加固（§7.6）。

---

## 9. 交接检查单（接手者逐项打勾）

- [ ] 仓库在 `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot Gateway\`，`git log` 正常（HEAD 应为 v0.3.0-beta 提交）。
- [ ] 远端 GitHub `main` + tags（v0.2.0 ~ v0.3.0）齐全。
- [ ] npm `dsh-bot-gateway` latest = 0.3.0-beta 可 `npm view` 到。
- [ ] 本机 `dsh-home\node_modules\dsh-bot-gateway\package.json` = 0.3.0-beta，compat tested 0.2.1-alpha.1。
- [ ] 重启 DSH 后 `/bot-gateway/api/status` 显示 `pluginVersion: 0.3.0-beta`。
- [ ] 重启后 NapCat 自动快速登录成功（看板「NapCat 管理」显示已登录，无需扫码）。
- [ ] 启动 NapCat 时桌面无 WSL/终端窗口。
- [ ] 看板「NapCat 管理」一键启动后 onebot11 恢复 connected；QQ 官方已 connected。
- [ ] `npm test` 14 套件全绿。
