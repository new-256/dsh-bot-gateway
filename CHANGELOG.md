# 更新日志（Changelog）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

每个版本标注**适配 DSH 版本**（该版本发布时实测通过的 DeepSeek Harness 版本；
查询当前 DSH 版本：`dsh --version` 或看「设置 → 关于」）。

## [0.3.10-beta] - 2026-10-23

> **适配 DSH：0.2.1-alpha.5**

> 修一个 **WSL 模式下常驻吃 0.25 个 CPU 核** 的性能缺陷（`conhost.exe --headless` 承载
> NapCat 会话导致），并把 NapCat 控制台输出从「被丢弃」改成「落盘可查」。

### 性能 / 资源
- **WSL 模式不再用 `conhost.exe --headless` 托管会话**（P0，实测 19%~37% 单核常驻）。
  旧实现把 `conhost --headless` 当无窗口宿主，结果 conhost 成了该会话控制台的**唯一出口**：
  WSL 给入口 bash 分配的 pty（`/dev/pts/0`）上每一条 NapCat/QQ 日志，都要被 conhost
  格式化进控制台屏幕缓冲区并滚动，而没有任何进程读它。CPU 与输出量成正比 —— 控制实验：
  静默会话 30s 内 0.000s（0%）、灌流会话峰值 32.4% 单核、输出一停立刻回到 0.000s；
  生产实测某次开机后 26.4 分钟累计 431s CPU（均值 **0.27 核**），且 `detached` 后
  父进程（DSH 后端）退出仍在烧 —— 全机 16 个 conhost 里 99.9% 的 CPU 时间就是它一个。
  现改为 **直接 `spawn('wsl.exe', …, { detached:true, stdio:'ignore', windowsHide:true })`**：
  `windowsHide` 走 `CREATE_NO_WINDOW`，不弹窗、也**不创建 conhost**；`detached + unref`
  保证父进程退出后会话继续存活（这个常驻 `wsl.exe` 同时是发行版的保活者：WSL 在没有任何
  Windows 侧 client 时会回收发行版内进程，实测 `setsid nohup … &` 后进程会被带走）。
  验收实测：承载该 distro 的 conhost **0 个**、托管 `wsl.exe` 40s 内 CPU 增量 0.00% 单核、
  `MainWindowHandle=0`、常驻 6.3 MB。
- **NapCat 入口输出落盘 + 定长轮转**：入口改为 `cd <cwd> && exec <entry> >>/var/log/napcat/console.log 2>&1`，
  超过 8 MiB 由 `find … -size +8388608c -exec mv` 滚成 `console.log.1`（只留一代）。
  原先 `stdio:'ignore'` 下这些输出被直接丢弃，出问题无从排查；现在可
  `wsl -d napcat-dsh -u root -- tail -f /var/log/napcat/console.log` 查看。
- **跨宿主命令行可移植性**：入口命令现在**不含 `$`、不含双引号**。实测 `wsl.exe … -- bash -c <cmd>`
  这条边界上 `$` 会被提前一轮展开（`X=abc; echo L=$X` 实际输出 `L=`，`echo literal-$-sign`
  输出 `literal-hBcsign`），双引号则会在某些宿主重解析命令行时被吃掉、把整条命令截断。
  两者都会让入口静默失败（现象：目录建了、日志没建、`wsl.exe` 秒退），故轮转判定改用
  不依赖变量的 `find`，`logPath` 也加了 `[/A-Za-z0-9_.-]` 白名单校验（不合规直接抛错）。

### 测试
- 新增 `test/version-consistency-test.mjs`（并入 `npm test`）：锁定四条发版不变量 ——
  `index.mjs` 的 `PLUGIN_VERSION` 必须等于 `package.json` 的 `version`、`publishConfig.tag`
  必须存在、CHANGELOG 必须有对应版本章节、`files` 白名单必须覆盖运行期必需文件。
  （本版正是只改了 `package.json` 忘了 `PLUGIN_VERSION`，导致装进 `node_modules` 的包对外
  仍自报 0.3.9-beta —— 升级看似成功、实际"看不出升没升"，这条测试就是防它复发。）
- 新增 `test/wsl-console-redirect-test.mjs`（并入 `npm test`）：锁定「入口重定向 + 无 `$` + 无双引号 +
  直接 spawn wsl.exe / windowsHide / detached」六条不变量，并静态守卫「不得再出现 `--headless`」；
  `DSH_TEST_WSL=1` 时额外用发行版内 `bash -n` 校验生成的命令语法。
- 新增 `test/wsl-console-acceptance.mjs`（`npm run test:wsl-acceptance`，真机破坏性、需 `--yes`）：
  按生产同一套参数重启会话，验收「conhost=0 个 + 托管进程 CPU<2% 单核 + 日志在增长 + 3001/6099 在监听」。
- 新增两个诊断脚本（不参与 `npm test`）：`test/wsl-holder-probe.mjs`（宿主对比）、
  `test/dsh-quote-probe.mjs`（`$`/重定向归属探针）。

### 升级提示
- 升级后需**重启 DSH 后端**（插件是宿主内模块，热替换不会生效）与 NapCat 会话；重启后
  `boot.log` 里应出现「控制台日志: /var/log/napcat/console.log」，且任务管理器里
  不再出现命令行含 `napcat-dsh` 的 `conhost.exe`。

## [0.3.9-beta] - 2026-10-11

> **适配 DSH：0.2.1-alpha.1**

> 本版承接 0.3.8-beta（因 npm token 失效，0.3.8 只发到了 GitHub），把代码审计的
> 其余高危项一次修完，**是首个同时进入 npm 的版本**。

### 安全
- **OneBot 控制通道不再裸奔**（高危）：`ensureConfigs()` 原先生成
  `host: 0.0.0.0` + `token: ''` 的 WS 服务配置 —— 本机任意进程（容器网络下同网段主机）
  连上 3001 即获得完整 OneBot 控制权（以你的 QQ 身份收发消息、读群列表），无需任何凭据。
  现自动生成随机令牌并**双写**：NapCat 侧 `onebot11.json` 与网关侧
  `adapters.onebot11.accessToken`；两侧不一致时以 `onebot11.json` 为准自愈。
  （容器模式 `host` 保持 `0.0.0.0` 是必需的——网关经 WSL 虚拟机 IP 直连，绕过不可靠的
  localhost 中继；令牌才是这道口的正确闸门。**首次生效需重启 NapCat**。）
- **`/api/quick-login` 补齐校验**：原先不校验 uin、不走「本机快速登录列表」白名单，
  与 `switch-account` 安全强度漂移。现两者共用同一校验函数（正则 + 白名单，失败关闭）。
- **副作用 GET 的跨站防护**：`/api/qr/onebot11/image`、`/api/qqofficial/bot-info|qr.png`
  有真实副作用/外呼配额，此前只受 POST 的 CSRF 校验保护。现对这几个路由在
  `Sec-Fetch-Site: cross-site` 时直接 403（不误伤看板自身的顶层导航 `none` 与同源子资源
  `same-origin`）。

### 可靠性
- **发送失败不再被吞、上层不再误记「已送达」**（用户静默收不到回复且永不重发）：
  `sendReplyBurst` 现返回是否送达；五个适配器的文本发送统一为
  「成功 `{ok:true}` / 确证失败 `{ok:false,error}`」，并补齐各平台的业务错误判定——
  **钉钉 `errcode`、飞书 `code`（HTTP 200 也算失败）**、QQ 官方被动回复窗口/条数上限
  （失败时回退 `seqUsed` 额度）、Telegram `res.ok`。未送达时**不写防重锚**，保留重试机会。
  OneBot11 的 `status:'timeout'` 保持「结果未知、不重发」策略（只记日志）。
- **`awaitIdleSafe` 增加绝对兜底超时**（默认 30 分钟）：此前唯一放行条件是收到
  `agent/status: idle`，若 idle 永不到来，回合会永久挂起——该用户后续所有消息都排在链尾
  永不执行（表现为「机器人死了但状态 running」），且每次挂起泄漏一个事件监听器。
- **五处 `core.onMessage(...)` 补 rejection 兜底**：未处理的 rejection 会按 Node 默认策略
  终止整个 DSH 后端。用 `Promise.resolve(...).catch(...)` 包裹，兼容同步/异步两种 core 实现。
- **`dispose()` 清理自动重启计时器并置 `userStopped`**：此前插件已卸载，计时器到点仍会把
  NapCat 重新拉起（用户以为「关了还在跑」）。
- **适配器启动失败回滚**：`mountAdapters` 中途抛错时，此前已启动的适配器无人能停
  （WS/定时器残留到进程退出）；现逆序 stop + 释放 Gateway。
- **`users.json` 损坏不再静默清空覆盖**、**`settings.save` 先落盘成功再提交内存**
  （原写失败会让内存与磁盘分叉，表现为「保存成功但重启回退」）、**users/state 用唯一临时名**
  避免并发 rename 抢同一路径。
- **`webui.json` / `onebot11.json` 全部改为原子写**（唯一临时名 + rename）：此前三处
  非原子读改写并发会互相覆盖旧快照（token / `autoLoginAccount` 被冲掉），读方还可能读到
  写了一半的 JSON。登录轮询回写 `autoLoginAccount` 前重读并合并，避免丢更新。
- **`JSON.parse` 与空 catch 治理**：登录轮询里 `webui.json` 解析失败此前被空 catch 吞掉，
  结果是「首选账号回写永久失效、每次重启都要扫码」且日志无痕；现已显式告警。轮询外层
  空 catch 也改为记日志。
- **`readJsonBody` 加固**：1MB 体积上限、15s 超时、监听 `aborted`（此前可被慢速请求挂住）。
- **`reconfigure` 串行化**：两次保存交错会丢配置并重复挂载适配器（双 Telegram 轮询 =
  409 永久失聪）。
- **`createWsServer` 无 `onError` 时也记日志**（监听失败原本静默无声，状态永远停在 starting）。
- **沙箱判定改 fail-closed**：`persona` 取不到（users 未就绪 / chatKey 未注册）时此前被当作
  「无沙箱的全局管理员」，`/pair`（外带手机配对令牌）与 `/cwd <任意路径>` 会放行。
- **Telegram 图片/文档上传超时放宽到 120s**（multipart 最大 20MB，15s 会在慢网误杀本该成功
  的上传；与 onebot11 文件上传的 120s 对齐）。文本发送仍 15s；其余发送类 `fetch` 也补上了
  超时（此前卡住会堵住该用户后续所有消息，因为发送在任务链上）。
- **看板轮询**：标签页隐藏时暂停、可见时立即刷新、`pagehide` 清理（此前无脑 3s 打一轮，
  服务端每次都连带打数个 NapCat 接口）。

### 测试
- 新增 `test/download-test.mjs`（`downloadToFile` 进度回调 + 跨作用域静态检查）。
- `test/path-resolution-test.mjs` 全仓扫描 `new URL(...).pathname` 反模式 + 捕获脚本可定位断言。
- `test/wsl-slowpath-test.mjs` 补 try/finally（中途失败原本残留临时 WSL 发行版占磁盘）。
- `npm run test:screen-e2e` 可复现「真实拉起 electron 捕获进程并落盘截图」。

### 文档
- `SPEC.md` 同步：status 响应不再含 `config`/`now`；refresh 失败返回 502；
  快速登录/切换账号共用 uin 校验；OneBot 正向 WS 令牌机制与「勿改回空串」；
  Host 主机名白名单不可退化为只比端口。

## [0.3.8-beta] - 2026-10-11

> **适配 DSH：0.2.1-alpha.1**

### 修复：屏幕监视不可用（用户报告「缺 lib/desktop-capture.cjs」）
- **根因不是文件缺失**：`lib/desktop-capture.cjs` 一直在包里（`npm pack` 可验证）。
  真凶是 `lib/screen-watch.js` 用 `new URL(...).pathname` 手写解码自身目录——**该方法
  不做百分号解码**，安装路径含空格（`...\AppData\Roaming\DSH Desktop\...`）时算出
  `DSH%20Desktop` 伪路径，`existsSync` 恒为 false，于是日志喊「捕获脚本缺失」并静默降级。
- 改用 `fileURLToPath()`（新增可测试接缝 `resolveCaptureScript()`）。
- **同类 Bug 一并清除**：`lib/core.js` 的 `getPaths()` 同样手写解码，且**还漏查
  `DSH_HOME`**——安装路径含空格时会凭空建目录、把 `tasks/state.json` 写到错误位置。
  已改走 `util.js` 的权威实现，消除重复实现漂移。
- **端到端实测**：真实拉起 electron 捕获进程并成功落盘截图（362.8KB）——
  `npm run test:screen-e2e` 可复现。

### 修复：无 Docker 机器一键安装 100% 失败（严重）
- `lib/napcat-process.js` 的 `downloadToFile()` 位于**模块作用域**，却给
  `createNapCatProcessManager` 工厂内的局部 `progress` 赋值。模块级函数看不到工厂闭包
  → fetch 拿到响应头即抛 `ReferenceError: progress is not defined`，WSL 慢路径安装
  （无 Docker 的机器）必然失败，面板只显示不可诊断的报错。
- 改为经 `onProgress` 回调上报（不再跨作用域引用），并导出该函数 + 新增
  `test/download-test.mjs` 锁定（含静态检查防回归）。

### 安全
- **状态接口不再下发配置**：`GET /api/status` 每 3 秒返回的 `config` 字段无任何前端
  消费者，却会把各平台密钥反复送到浏览器。已移除（配置请走 `/api/settings`）。
- **脱敏函数补齐递归**：`getSanitizedConfig()` 旧实现只遮 adapter 顶层 4 个字段，
  漏掉嵌套的 `adapters.onebot11.napcatWebui.token` 等真实凭据；改为按键名模式递归遮蔽。
- **封堵 DNS rebinding**：`validateRequestSecurity` 原先只比对 Host 的**端口**，
  `Host: attacker.com:<port>` 可通过；现增加主机名白名单（仅 127.0.0.1/localhost/::1）。
- **修复命令注入**：`resolveWslLaunchSpec` 把镜像元数据 `workingDir` 未转义拼进
  `bash -c "cd ${cwd} && exec …"` 以 root 执行；现加白名单校验 + 单引号转义。
- **XSS 收敛**：看板账号胶囊把 uin 拼进 `onclick` 的 JS 字符串上下文，`esc()` 的 HTML
  实体在解析 JS 前已被解码（可闭合字符串注入）；uin 现强制收敛为数字。

### 可靠性
- **`taskkill` 补 `'error'` 监听**（3 处）：spawn 失败时只发 `'error'` 不发 `'close'`，
  原实现会让 stop() 永挂 + 抛未捕获异常崩后端；现补错误通道与 15s 兜底超时。
- **`dispose()` 改为 `await task.dispose()`**：原先未 await，rejection 逃逸成
  unhandledRejection 可终止整个后端；且不等句柄释放就重建适配器会让用户会话变砖。
- **users.json 损坏不再静默清空**：旧实现「按空表处理」后，下一次 persist 会用空表覆盖
  磁盘（人格/模型丢失、被封禁用户自动解封，不可逆）。现损坏时改名留存为
  `.corrupt-<ts>` 并拒绝写盘；持久化改用唯一临时名，避免并发 rename 抢同一路径。
- **NapCat 存活探测区分三态**：`pgrep … || true` 让退出码恒为 0，把「探测失败」与
  「未运行」混同，可能在已运行的发行版里再起一个 NapCat。现用显式哨兵，探测失败按
  「已在运行」失败安全处理。
- **捕获进程重启改指数退避**：原为固定 5 秒无限重试，永久性失败会形成崩溃-重启死循环；
  现复用既有 `createBackoffScheduler`（5s→60s，存活超 1 分钟重置），`stop()` 中销毁。
- **交付锚记只在送达后写入**：`sendReplyBurst` 现返回是否送达；OneBot11 `sendText` 在
  `failed`/`error`/无连接时返回 `{ ok:false }`（超时仍按「结果未知、不重发」处理）。
  失败却写锚记会导致该内容**永不重发**——用户静默收不到回复。
- **启动日志落对位置**：`boot.log` 原用 `dirname(rawConfig.settingsPath)`，默认空串时
  `dirname('')==='.'` 会写进 cwd；现与 SettingsStore 同一套权威解析，并在首次写入前建目录。

### 测试
- `test/path-resolution-test.mjs` 升级为**全仓扫描** `new URL(...).pathname` 反模式
  （此前只扫 `util.js`，所以 screen-watch/core 的同款 Bug 一直漏网），并新增
  「含空格路径下捕获脚本可定位」断言。
- 新增 `test/download-test.mjs`、`test/screen-e2e-verify.mjs`
  （真实 electron 捕获端到端，`npm run test:screen-e2e`）。
- `test/wsl-slowpath-test.mjs` 补 try/finally：中途失败原本会残留临时 WSL 发行版占磁盘。

## [0.3.7-beta] - 2026-10-10

> **适配 DSH：0.2.1-alpha.1**

### 新增：QQ 登录页支持切换账号
- **账号切换胶囊列表**：QQ 个人号页登录框下方常驻「切换账号」区，展示本机全部有会话票据的
  账号（来自 NapCat `GetQuickLoginListNew`，带**头像 + 昵称**；无昵称显示 UIN，头像加载失败
  自动降级为首字母占位）。当前账号标绿色「当前」并禁用，NapCat 持久化的下次启动自动登录账号
  标蓝色「默认」。
- **一键顶号切换**：点击其它账号 → 确认弹窗 → 调 `SetQuickLogin`（与官方 webui 同款机制，
  协议层顶号、无需扫码、无登出步骤）；成功后自动调 `SetQuickLoginQQ` 持久化首选账号，保证
  **重启后登录的就是新选的号**。前端 3s 轮询自动收敛到新账号的在线态。
- **安全**：切换目标必须在快速登录白名单内（防止拿任意 QQ 号尝试顶号）；uin 格式校验；
  沿用 Loopback + CSRF 三层防护。
- **配套修复**：状态接口现在无论是否登录都返回账号列表（此前仅未登录时返回，导致已登录页
  无切换入口）；登录轮询回写 `autoLoginAccount` 改用 `GetQQLoginInfo` 解析真实当前账号
  （此前新版 NapCat 登录态不返回 uin，手动切换后重启会回退到旧账号）。

## [0.3.6-beta] - 2026-10-09

> **适配 DSH：0.2.1-alpha.1**

### 新增：主题模式选择器（跟随 DSH / 强制浅色 / 强制深色）+ 亮色层级修复
- **主题分段控件**：看板页头右上角新增「🌐 跟随 / ☀️ 浅色 / 🌙 深色」胶囊切换器。
  - **跟随（默认）**：继承 DSH 全局主题（读父文档 `<body>` 计算令牌，见 0.3.5 修复），
    宿主换肤经 MutationObserver 实时跟随；
  - **浅色/深色**：用内置调色板（提取自 DSH 官方 `dsh-client-ui-theme` 亮/暗双主题
    真实解析值）强制覆盖全部令牌，看板自绘背景（`body.gw-forced`），与宿主明暗解耦；
  - 选择持久化到 `localStorage(gw-theme-mode)`，刷新/重开保持；`color-scheme` 随明暗
    自动设置，原生控件（滚动条/复选框/下拉）不再错配。
- **亮色层级修复**：DSH 亮色主题下 `bg-base/bg-layer-1/2/3` 全为 `#fff`，导致看板
  「白底白卡、层级消失」。新增语义表面令牌 `--gw-surface/-2/-3`（`label-primary` 向
  `bg-base` 小比例混合，亮/暗自适应），卡片/导航/按钮/表头/提示条等 12 处表面背景
  统一换用，亮色下呈现浅灰卡片、暗色下呈现浮起卡片。
- **窄容器响应式**：主题控件在极窄 iframe 下自动换行到标题下方，不遮挡、不溢出。

## [0.3.5-beta] - 2026-10-09

> **适配 DSH：0.2.1-alpha.1**

### 修复：亮色主题下内嵌看板仍渲染深色（主题令牌桥接读错元素）
用户截图暴露：设置弹窗是**亮色**（白底），但内嵌看板里的卡片/文字却是**深色配色**，
标题几乎白底白字看不清。
- **根因**：DSH 把 `--dsw-alias-*` 设计令牌定义在父文档的 **`<body>`**（亮色）与
  `body[data-ds-dark-theme]`（暗色）上；而看板的主题桥接脚本却从
  `getComputedStyle(document.documentElement)`（即 `<html>`）读取 —— `<html>` 作为
  `<body>` 的**父元素不会继承**子元素的自定义属性，于是每个令牌都取到空值，
  iframe 静默回退到 CSS 内置的深色 fallback，造成「亮色弹窗里嵌深色看板」的错配。
- **修复**：桥接改从 `parent.document.body` 读取计算样式；并加父 body 未就绪时的
  重试（最多 ~2s）。亮/暗/换肤现在都能正确跟随宿主主题。

### 优化：设置看板内嵌布局（占满空间 / 导航换行 / 滚动条可见）
针对「机器人网关」在 DSH 设置弹窗里的内嵌观感做三处修复：
- **占满空间**：客户端分区（`client.js`）原先给 iframe 固定 `62vh` 高度，在设置面板
  的定高内容区里会留下一条死白。改为 `height:100%` 精确铺满宿主 `.options`
  （`flex:1` + 父面板定高，百分比高度可解析），并保留 `min-height` 兜底；
  「↗ 新窗口打开」从底部占位行改为右上角悬浮按钮，不再吃纵向空间。
- **导航换行**：顶部平台标签栏（总览/用户/QQ个人号/QQ官方机器人/Telegram/飞书/钉钉/
  通用设置 共 8 项）在窄容器下原先被横向裁切且滚动条被显式隐藏，导致飞书/钉钉/通用
  设置不可见、不可点。改为 `flex-wrap:wrap` 自动换行，所有标签在任意宽度下都完整可见；
  移除窄屏 `nowrap + 隐藏滚动条` 的旧覆盖。宽屏（独立打开）仍保持单行。
- **滚动条可见性**：看板内滚动条滑块原用 `--dsw-alias-scrollbar-bg-l2` 令牌，在**亮色主题**
  下接近白色、在浅底上几乎看不见。改用主题中性的 `label-secondary` 半透明色 +
  `background-clip:padding-box`，并为 Firefox 补 `scrollbar-color`，亮/暗主题下都清晰可拖。

## [0.3.4-beta] - 2026-10-09

> **适配 DSH：0.2.1-alpha.1**

### 修复：安装路径含空格时推导出 `%20` 伪目录（会导致配置丢失）
> 在真实环境做冷启动回归时发现：DSH 装在 `...\AppData\Roaming\DSH Desktop\...`
> （路径含空格）下时，插件把配置写进了一个**凭空新建的伪目录**
> `...\AppData\Roaming\DSH%20Desktop\...`。
- **根因**：`getDshHomeDir()` 用 `new URL('.', import.meta.url).pathname` 取得自身目录，
  而 `pathname` **不做百分号解码** —— 空格保留为字面量 `%20`，于是推导出并不存在的
  `DSH%20Desktop\dsh-home`，且因判据不成立而落到 `runtime-data` 兜底分支。
- **影响**：该分支下每个目录都会被新建，`settings.json` 与 NapCat 的 `webui.json` 被写到
  错误位置；随机生成的 WebUI token 会随之覆盖发行版内的正确 token，导致 NapCat WebUI
  鉴权失败（`token is invalid` / `token is empty`）、无法驱动快速登录、二维码取不到。
- **修复**：改用 `fileURLToPath` 正确解码路径；并把 `DSH_HOME` 环境变量提为**首选**判据
  （DSH 运行时给出的权威值，比位置推断可靠），位置推断仅作回退。
- **防回归**：新增 `test/path-resolution-test.mjs`，在临时目录构造**含空格的真实安装布局**
  并断言不再出现 `%20`、解析结果落在正确 DSH Home 下；已并入 `npm test`。

### 修复：`ss`/`netstat` 缺失时的存活误判（健壮性）
- 部分精简发行版内没有 `ss`/`netstat`，仅凭端口判断会误报「未启动」。存活检测以
  `pgrep` 进程判据为准，端口仅作辅助。

## [0.3.3-beta] - 2026-10-09

> **适配 DSH：0.2.1-alpha.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 修复：NapCat 完全不自动启动（三个叠加根因，全部实测定位）
> 0.3.2 重启后仍显示「启动 NapCat WSL 发行版」。逐层实测后定位到三个独立 bug，
> 任一存在都会导致「发行版永不启动」，本版全部修复并端到端验证。
- **根因 1：`wslNapcatAlive()` 的 pgrep 自匹配**。原写法
  `pgrep -f 'entrypoint.sh|/opt/QQ/qq'` 会匹配到承载它的
  `bash -c pgrep -f 'entrypoint.sh…'` **自身命令行**，恒返回「存活」。于是
  `start()` 每次都误判「NapCat 已在运行中」直接 return，从未真正启动，发行版随即被
  WSL 回收。改为 bracket 写法 `[e]ntrypoint\.sh|[/]opt/QQ/qq|[n]apcat\.mjs` 消除自匹配。
- **根因 2：隐藏启动与 `detached` 不兼容**。Node 的 `detached: true`（DETACHED_PROCESS）
  与 `powershell.exe` 组合时，powershell 会立刻以 code 0 退出且什么都不执行 ——
  表现为「预暖 WSL 发行版 60s 超时」。实测改为非 detached 后 5s 内就绪。
- **根因 3：非 detached 的 holder 会随 DSH 后端退出被回收**。改用 Windows 自带的
  `conhost.exe --headless` 承载 wsl.exe：既不创建任何可见窗口（`detached` 直接
  spawn wsl.exe 会弹 WindowsTerminal，实测确认），又因 detached 由系统持有，
  父进程退出后 NapCat 持续在线。

  > 实测结论（2026-10-09，Windows 11 + WSL2）：冷启动 → 预暖 2.5s 就绪 → 启动 holder
  > → 30s 内自动快速登录成功 → 宿主进程退出后发行版仍存活 + 零可见窗口。

### 优化：登录二维码区的状态化呈现
- 二维码区改为**状态驱动渲染**：NapCat 未安装/未启动/安装中/已登录/待扫码各自有
  明确文案与操作，**不再在进程未运行时渲染 `<img>`**（此前表现为一个硕大的空白框）。
- 图片加载失败自动重试 8 次（每 4s），期间显示「二维码准备中…」；彻底失败则替换为
  带说明的提示块，不再留空白或裂图。
- 修复兜底分支的 DOM 替换异常：原先按 `img.parentNode.parentNode` 取宿主，当
  `.qr-frame` 直接挂在 `.qr-box` 下时该节点即 `.qr-box` 自身，`replaceChild` 会因
  「目标不是自己的子节点」抛 `NotFoundError`，导致重试耗尽后二维码区卡在裂图状态。
  改用 `img.closest('.qr-box')` 定位待替换块，并保留 `img.parentNode` 回退。

### 优化：控制台界面与交互整体打磨
- 统一设计变量（间距/圆角/阴影/过渡），重做导航选中态、按钮体系（主/次/幽灵/危险）、
  表单焦点态、表格表头与行 hover、状态徽章与进度条质感。
- 补齐 `:focus-visible` 焦点环、`:disabled` 态与窄屏响应式（导航横滚、网格单列、
  表格横向滚动不溢出）。
- 空态/加载态改为居中留白的专业占位。

## [0.3.2-beta] - 2026-10-09

> **适配 DSH：0.2.1-alpha.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 修复：NapCat 开机自启在 QQ 首启崩溃后永久不再拉起
> 0.3.1 重启后实测：看板显示「启动 NapCat WSL 发行版」，发行版未在运行——挂载时
> 虽调用了 `start()`，但 QQ/Electron 在冷启动引导阶段偶发崩溃，holder 退出即终止整个
> 发行版，且 **wsl 模式此前没有任何重启监管**（docker 模式靠 `--restart` 策略兜底）。
- **新增 WSL holder 崩溃监管**：托管进程意外退出（非用户主动 stop）时，按指数退避
  （5s→10s→20s→40s→60s，上限 5 次）自动重启 NapCat，等价 docker 的
  `--restart unless-stopped`；稳定运行 60s 后清零崩溃计数。达上限才置错误态。
- `start()` 主动发起时重置 `userStopped`，保证「停止后再启动」的崩溃监管重新生效。

### 修复：登录成功后 autoLoginAccount 不落盘
- `CheckLoginStatus` 在已登录态的响应里通常不含 `uin`，导致 poller 的
  「登录成功写回 autoLoginAccount」分支不成立。现以本次发起快速登录的账号兜底，
  正确写回 `autoLoginAccount` 并同步进发行版，后续启动优先复用同一账号。

## [0.3.1-beta] - 2026-10-09

> **适配 DSH：0.2.1-alpha.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 修复：0.3.0 自动快速登录在新版 NapCat 上实际不生效
> 0.3.0 发布后实测发现：电脑重启后仍需手动扫码。逐层排查出三个叠加 bug，本版全部修复。
- **修复 WebUI 鉴权协议代际不匹配**：登录状态轮询此前直接以
  `Authorization: Bearer <原始token>` 调用 NapCat WebUI，而 NapCat ≥ 4.7.x 要求先
  `/api/auth/login`（`sha256(token+".napcat")` 或旧版明文 token）换取 1 小时有效的
  Credential，再以 Credential 鉴权——裸 token 一律 401/Unauthorized，导致
  登录状态探测、快速登录列表拉取从未成功。现统一复用 `NapCatClient`
  （自动 hashed/legacy 双协议登录、过期刷新、401 重登）。
- **修复快速登录列表解析**：新版 NapCat 的 `GetQuickLoginList` 返回 **UIN 字符串
  数组**（如 `["1284433843","811171695"]`），旧代码按对象取 `item.uin` 得到全空
  列表。`NapCatClient.GetQuickLoginList` 现同时兼容字符串数组与对象数组。
- **修复登录状态探测端点 404**：该版本 NapCat 无 `/api/Bot/GetLoginStatus`
  （实测 404），改用 `/api/QQLogin/CheckLoginStatus`。

### 修复：登录二维码在 NapCat 未就绪时显示为裂图
- 看板 `<img>` 此前无 `onerror` 兜底：NapCat 未启动 / WebUI 尚在引导（启动后需
  数十秒）时接口返回 404 文本，浏览器直接画出裂图（占位图标 + 「登录二维码」
  叠字）。现新增自动重试（每 5 秒、共 6 次），NapCat 就绪后自动出图；
  持续失败则替换为友好提示，不再显示裂图。

## [0.3.0-beta] - 2026-10-08

> **适配 DSH：0.2.1-alpha.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 修复：电脑重启后 NapCat(QQ) 无需再手动扫码
- **修复 wsl 模式登录状态轮询被守卫永久拦截的 bug**：`isRunning` 此前只在 windows 模式
  置位，wsl/docker 模式下登录轮询永远不执行 → `autoLoginAccount` 从不落盘（webui.json
  实证缺失该字段）。现在 wsl/docker 启动路径均正确置位，轮询恢复工作。
- **新增开机自动快速登录**：NapCat webui 可达且未登录时，自动调用
  `GetQuickLoginList` → `SetQuickLogin`，复用发行版 VHD 内持久化的 QQ 会话票据
  （优先上次登录账号 `autoLoginAccount`）。票据有效则重启后自动登录、无需扫码；
  票据过期才回落二维码（面板正常显示）。
- 登录成功检测继续写回 `autoLoginAccount` 并同步进发行版（下次启动优先用它）。

### 新增：WSL 窗口不再出现在桌面
- **完全无窗口启动 WSL**：实测直接 `spawn('wsl.exe')` + `windowsHide` 冷启动发行版时，
  wslhost/conhost 仍会分配控制台（桌面弹窗）。改为
  `powershell.exe -WindowStyle Hidden -Command "wsl.exe ..."` 包裹（实测零新控制台
  进程、零可见窗口）启动 NapCat 托管进程。
- **冷启动预暖**：wsl 模式启动时先用无窗口方式预暖发行版（幂等），后续
  `syncConfigsToDistro` / 探测 / 托管启动均不再触发可见控制台。

### 兼容更新（适配 DSH 0.2.1-alpha.1）
- 本机 DSH 已升级至 0.2.1-alpha.1（全部 @deepseek-ai/* 同版）。逐项核对宿主服务
  （webServer / clientModules / sessionTitle / agents / agentDefaultModel /
  agentPresets / sessionPersistence / sessions）与浏览器半边契约（client-modules /
  settings.section 插槽 / --dsw-* 主题令牌 / client-ui-slots），全部一致；
  `dsh.compat.testedDshVersion` 0.1.7-rc.1 → **0.2.1-alpha.1**。
- 迁移源码仓库至 `C:\Users\lcl\Desktop\DSH插件开发\DSH Bot Gateway`（git 历史完整保留）。

## [0.2.3-beta] - 2026-10-06

> **适配 DSH：0.1.7-rc.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 兼容更新（适配 DSH 0.1.7-rc.1）
- **实测并声明适配 DSH 0.1.7-rc.1**：全部宿主服务依赖（webServer / clientModules /
  sessionTitle / agents / agentDefaultModel / agentPresets / sessionPersistence /
  sessions）与浏览器半边契约（client-modules 按 `dsh.client.platform` 扫描、
  `slots.register("settings.section")` 设置分区、`--dsw-*` 主题令牌）逐项核对
  0.1.7 实现，全部一致；`dsh.compat.testedDshVersion` 0.1.2-rc.1 → **0.1.7-rc.1**。
- **运行实证**：0.2.2-beta 已在 0.1.7-rc.1 上连续冷启动挂载成功（boot.log
  2026-10-06 记录：webServer 就绪 + 适配器装配完成），本版即为该状态的正式声明。
- **前瞻说明**：/pair 依赖的 `mobileCompanion` 服务在 0.1.7-rc.1 尚不存在（未发布），
  命令会友好提示「未安装 dsh-mobile-companion 插件」——代码就绪，待 DSH 发布该
  服务后即可生效；0.2.0-rc.2（npm latest）升级前需复测本插件契约（见交接文档）。

## [0.2.2-beta] - 2026-10-06

> **适配 DSH：0.1.7-rc.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 新增 /pair 手机配对命令
- **新增 `/pair` 命令（别名 `/配对`、`/mobile`）**：调用 Cordis `mobileCompanion` 服务的 `pairingInfo()` 接口获取局域网直连地址、深链与配对二维码并发送给用户。未安装插件时友好提示前往插件市场安装。
- **最高权限安全闸门**：配对信息包含主机访问令牌，严格限制仅限全局管理员人格（`danger-full-access`）私聊获取，群聊与普通受限人格自动拦截。
- **跨渠道二维码出站**：使用 PNG Buffer 调用适配器 `sendImage`（OneBot11 base64 / Telegram sendPhoto 原生兼容），并附带规范指引文字消息（含深链与浏览器访问地址）。
- 新增 `test/pair-command-test.mjs`（14 套件全绿）。

## [0.2.1-beta] - 2026-09-09

> **适配 DSH：0.1.2-rc.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 设置页面 UI 与 DSH 主题对齐
- **主题令牌桥接**：看板以同源 iframe 内嵌于 DSH「设置 → 机器人网关」分区，
  现从父文档继承 `--dsw-*` 设计令牌（底色/文字层级/边框层级/状态色/主按钮/字体等
  23 项）—— 暗色、亮色、任意换肤**实时跟随** DSH 外观（MutationObserver 监听
  主题属性切换），不再是一套自绘深色皮肤。
- 全部手写色值重构为 `var(--dsw-alias-*, <原色fallback>)`：独立打开
  `/bot-gateway/`（非 iframe）时走向 fallback 深色，观感不变。
- 内嵌态看板底色改透明（`body.dsh-embedded`），面板自身层级背景透出，衔接自然。
- 按钮/徽标白字、危险按钮红等同样映射到对应令牌（label-primary-inverted、
  state-error-primary）；字体接入 `--dsw-font-family`。

## [0.2.0-beta] - 2026-09-08

> **适配 DSH：0.1.2-rc.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### npm 标准包化（按 DSH 规范重构，0.2.0-beta）
- **可通过正常 npm 渠道安装**：`dsh plugin --profile <name> add dsh-bot-gateway`
  （或 `npm i dsh-bot-gateway`），组合里以**单行裸包名**挂载
  `name: dsh-bot-gateway` —— 宿主半边 = 包 `main`（index.mjs），浏览器半边 =
  package.json `dsh.client` 声明 + `exports["./client"]`（client.js），无需单独的
  client 行与 `client-entry.mjs` 空占位（已删除）。
- package.json 对齐规范：`main` / `exports` / `files` 白名单 / `keywords` /
  `engines` / `dsh.client` / `dsh.compat`（对照 dsh-model-status 同构）；发布范围
  27 文件 217.8kB（无测试无探针）。
- **退役 `?v=` 缓存链**：lib 与测试全部改为普通 import；`index.mjs` 的 `V` 常量、
  `gateway.deployV`、webui 状态里的 `deployV` 字段全部移除（版本 = package.json）。
- 运行时数据路径保持 dsh-home 回退（settings/state/tasks 未注入 config 时按
  `$DSH_HOME/bot-gateway/` 推导）—— 裸包名行零配置开箱即用。
- 本机部署从 file:// 开发态迁到 npm 安装态：`dsh-home/node_modules/dsh-bot-gateway`
  真实包目录（本地 tgz 安装，profiles/web 有 junction 镜像），组合行已换裸包名。
- 文档：README 新增「安装（正常 npm 渠道）」章节，改代码/双半边/复现流程章节
  全部改写为 npm 发布流；SPEC「运行环境事实」同步。
### /桌面 现拍现发 + 锁屏改抓应用实时画面
- **`/桌面` 即时拍摄**：旧实现发"目录里最新一张"（上一周期的存货，最长滞后一个
  捕获间隔）；现改为 `requestShot` —— 向捕获进程发 `shot` 指令、等"请求之后新落盘"
  的文件，现拍现发。捕获进程串行化（`enqueueCapture` 队列），周期拍、按需拍、锁屏
  抢帧不交错写文件；进程不在/超时回落目录最新一张（尽力而为）。
- **锁屏不拍锁屏**（用户要求：锁屏时截图应是桌面应用的实时运行情况）：
  - powerMonitor 跟踪 `lock-screen`/`unlock-screen`；锁定瞬间先抢一帧实况；
  - 屏幕源全黑/为空同样按锁屏处理（进程在已锁状态启动时事件不补发，黑帧自愈）；
  - 锁屏时改抓**窗口源**：标题有效、画面非黑的最大窗口实时画面（黑帧抽样判定，
    64×64 网格采样 >99.5% 暗即黑）；文件名带 `-L` 标记；
  - 窗口画面也冻结（系统级）时回退最后一张可用全屏帧（仍带 `-L`，诚实标注）；
    `/桌面` 回复据标记注明「🔒 屏幕处于锁定状态——这是当前桌面应用的实时画面」。
### 桌面截图监控：免打扰时段
- **`desktopWatch.dnd`**（`{ enabled, start, end }`，如 `23:00 → 08:00`，可跨零点）：
  时段内不自动推送截图 —— 适合夜间，不被一分钟一张的截图轰炸。
- **静默语义**：截图照拍、滚动保留照做；期间的新截图直接入档（基线），时段结束后
  **只推最新的**，不把夜里攒的一口气砸给用户；补发队列同样冻结到时段外。
- **`/桌面` 不受限**：免打扰时段内手动要图照常（用户主动要的）。
- 判定为纯函数 `inDndWindow`（起止相同/格式非法视为关闭 —— 宁可不静默，不可误静默）；
  起止相同视为关闭。看板「桌面截图监控」新增免打扰开关与起止时间输入；`status()`
  投影 `dnd` 配置与实时 `inDnd`；首推说明带免打扰时段。
- screen-watch 支持时钟注入（`now`）并暴露 `poll`（测试钩子）；electron 探测改为
  `BOT_GATEWAY_ELECTRON` / `DSH_WORKSPACE` 环境变量 + `~/Desktop/DSH` 兜底（去个人路径）。
- 新增 `test/screen-watch-test.mjs`（20 项：窗口边界/跨零点/静默入档/不积压补发/
  补发冻结唤醒/手动要图不受限），npm test 收录至 13 套件。

## [0.1.0-beta] - 2026-09-06

> **适配 DSH：0.1.2-rc.1**（实测版本；宿主半边自 0.1.2-alpha.4 起兼容，见 `package.json` 的 `dsh.compat`）

### 多媒体承载（图片 / 文档 / 语音 / 视频）
- **入库**：用户发来的媒体从平台 CDN 抓进**其自己工作区**（沙箱内）—— `data/media/YYYY-MM/DD-HHmmss-<sha8>.<ext>` 按月分区落盘，避免单目录文件过多；内容寻址去重（同文件重发不重复落盘，索引记引用）。
- **索引**：`data/media/index.jsonl` 追加式（一行一条 JSON：ts/date/kind/file/name/mime/bytes/sha/from）—— 一条约 150-200B，10 万条 ≈ 18MB，grep 毫秒级命中；不改写历史。
- **机器人自取**：本轮 prompt 附一段媒体说明（相对路径 + 可用操作），机器人用 **read_image 看图**（tool-fs 走宿主 attachments 归一化）、read 读文档、grep 索引找"那张图/那份文件"。不向用户念路径（保密层不变）。
- **护栏**：单文件 20MB 上限（流式提前中断）、单条消息 6 个附件、类型白名单（image/file/record/video）、下载 30s 超时、可选保留天数清扫（0=永久）；下载失败/超限只记跳过原因，绝不影响回话。
- onebot11 适配器解析 CQ 码与数组两种消息形态，缺 url 时惰性调 get_image/get_file 解析；纯媒体消息（不带文字）也放行并补占位文本。
- 新增面板「通用设置」媒体开关/上限/保留天数，新增 `GET /bot-gateway/api/media?key=&kind=&date=&q=` 检索路由；新增 `test/media-test.mjs`（10 例，全绿）。
- 语音暂无自动转写（说明里如实告知机器人"需要内容就问用户"）；Telegram/飞书/钉钉的媒体提取待接（框架已通用）。
### 表情表按 NT QFace 真值整体重建（拥抱→握手事故）
- **事故（用户报告）**：会话最后一条消息，安慰的 `[表情:拥抱]` 渲染成了握手。
- **根因**：OneBot face id 实为 NT QFace 表的 **QSid**，而旧表按经典 0-104 名单发 id —— 两者大面积错位：拥抱 78→渲染握手（真值 49）；微笑↔惊讶互换（0/14）；挥手(99)→鼓掌；太阳(76)→赞；蛋糕(68)→丢消息…… 铁证：旧存活探测的 71 个 id 恰好等于 QFace 表 QSid ∩ 0-104，一个不差 —— 探测验的是 id 存活，渲染的是 QSid 语义。
- **修复**：从 NapCat napcat.mjs 内嵌的 QFace 表（329 项，test/qface-pairs.txt）整体重建 `lib/faces.js` —— 出站白名单 102 个真值名（含此前不可用的 可怜111/委屈106/亲亲360/贴贴350/比心319/么么哒410/抱抱222/晚安384/笑哭182/doge179/裂开357/emo382/吃瓜271/暗中观察269/无语462/心动472/干饭475 等），入站全表 329 项（用户发的任何脸模型都能读懂真名）；死名映射（礼物→比心/强→赞/弱→差劲/足球→篮球…）。
- **规则手册 v3**：表情名单按真值全集更新（AGENTS.md 自动重写）。
- faces-test 重写：真值断言（拥抱49/微笑14/挥手129/贴贴350…）+ 出站表 id 必须在 QFace 全表内的不变量校验。
### 联络官派发铁律 + 非回合自主输出推送（会话顺畅优先）
- **指令（用户）**：所有非会话任务默认交给子代理，保证会话的顺畅。
- **规则手册 v2**：`工作模式` 从「优先派」改为「默认派」铁律 —— 凡是要产出物/要查证/长文档/多步操作/预计跑十几秒以上的，一律 subagent 派发，主会话不跑长活（一跑几十秒，用户插话就卡）；`意图优先` 同步。判断标准：这条消息需要你「动手做东西」还是「动嘴说话」。
- **非回合推送（deliverOffTurnOutput）**：补上派发架构的送达缺口 —— 子代理完成通知唤醒主会话转述时没有运行中回合，runTurn 不会交付这段文本。网关在 session/event 的 assistant/message 分支检测（非 running + 活跃任务 + 非空文本 + 防重）→ 推给用户：DSML 剥离、[表情:] 按渠道、[发文件:] 标注从待发盘匹配送达、sendReplyBurst 拆条、markOutbound 降噪。这同时是未来主动消息（proactive）的基础通道。
- **潜伏 bug 修复**：runTurn 诊断采样器裸读 `task.agent.session` —— 采样期（6s）内 agent 被 dispose 置空则定时器崩溃；超时保护的 `task.agent.cancel` 同样加守卫。
- smoke 补测试 19（非回合推送/防重/running 与活跃守卫/标注剥离/渠道差异）。
### extractFinalText 回合窗口（断联/意外结束不重推旧回复）
- **问题（用户反馈）**：模型断联或会话意外提前结束时，机器人把**上一条回复**又推给用户一遍。
- **根因**：`extractFinalText` 逆序扫全部会话事件找最后的 assistant/message —— 本轮零产出时捞到的是上一轮的旧回复，被当成本轮最终回复发出；且非空文本还躲过坏会话自愈判定（只认空回复）。
- **修复**：提取限定本回合窗口（`startEventsCount` 起）—— 窗口内零产出返回空，由上层走自愈重跑或「咦，这轮没接上话」兜底，绝不回捞旧回复。顺带修复纯媒体轮（只发图/文件无正文）误触发兜底话术的问题。
- smoke 补测试 18：窗口内取新回复 / 窗口越过全部事件返回空 / block 数组拼接。
### 上下文架构迁移：静态规则 → AGENTS.md（DSH 原生工作区指令）
- **用户反馈**：每次部署重锚把整坨前言（说话方式/禁止/保密/交付/表情/角色卡机制/记忆分层/联络官 + 档案摘要）砸进一条用户消息 ——「很影响使用感受」。
- **架构**：静态规则整体迁入每个用户工作区的 `AGENTS.md`（新增 `lib/rulebook.js` 的 `buildRulebook()`，`seedWorkspace` 版本门控播种/重写，`RULEBOOK_VERSION` bump 即更新）。走 DSH 原生 `agent-instructions` 机制：agent 启动时作为 `<system-reminder>` 基线自动进上下文，文件变更后自动 reconcile 成 Updated instructions —— 完全不占用户消息。
- **用户消息瘦身为纯动态**：时间锚一行（现在时刻+距上条间隔）+ 待发文件简报一行（有攒下的成品才出现，`pendingTrayBrief`）。会话首轮前言只剩实时角色卡节选 + 用户档案摘要 + 全局规则（一次性）。
- **部署重锚机制退役**：`PREAMBLE_V` / `markPreambleVersion` 删除 —— 规则更新 = bump `RULEBOOK_VERSION` → AGENTS.md 重写 → 会话自动 reconcile，不再有「部署后一条消息被整坨前言污染」。
- **联络官开关移除**（面板/配置）：静态规则常驻 AGENTS.md 后开关失去意义，聊天网关固有联络官模式。
- 测试：smoke 重写测试 13（规则手册全量断言 + 前言瘦身断言）+ 删 15d 重锚子测试；file-outbound 断言迁规则手册 + `pendingTrayBrief`；users-test 补 AGENTS.md 播种（版本标记/同版本幂等/旧版本重写）。
### 时间锚：模型时间感随现实走（时间停留在上条消息问题）
- **问题**：模型没有任何「现在几点」的注入，时间感冻在上一条消息的时刻 —— 用户睡一觉醒来或白天回来，机器人还停留在昨晚的时间说「怎么还不睡」。
- **机制**：每条消息到达时打时间锚 `（现在：YYYY-MM-DD HH:mm 周X 时段，距用户上一条消息 X小时Y分）`，随用户消息一起进上下文（runTurn 注入；steer 中途消息同样带锚）。间隔依据 chat.lastInboundAt（会话级跨任务，到达时先读旧值算间隔再刷新）；锚 10 分钟新鲜度，过期现场补。时段：凌晨/早上/上午/中午/下午/傍晚/晚上/深夜；间隔分钟起显示，小时/天递进换算。
- **前言守则**：时间/时段感知永远以每条消息前的（现在：…）为准 —— 隔几小时以上自然衔接今早/昨晚，白天别当熬夜，日期推算纪念日也以它为准。
- smoke 补测试 17：锚格式/时段边界/间隔换算（7小时22分/1天2小时/短间隔不显示）/前言守则。
### 待发文件标注交付 + 图片工作区兜底扫描（01:51「我想看看你」事故复盘）
- **事故**：深夜陪伴巅峰时刻（自拍 + 哄睡关怀），v72 台账机制把攒下的两个考试文件自动甩进对话 —— 情感氛围断崖；且 txt 是 23:12 发过的（台账冷启动未播种旧发送记录 → 重复发送）。同轮自拍照生成了（generated/selfie-2026-09-06-night.png）却没发出去 —— extractTurnImages 只扫主会话事件，subagent 生成路径不在其中，「刚拍给你看的」成了空话。
- **交付时机归模型**：发件盘拆两类 —— 本轮新写入照旧自动发（当场要当场给）；之前攒下的不再自动发，改由模型在回复末尾标注 `[发文件:文件名]`（多条可叠，剥离后正文无痕）触发发送。前言注入实时待发清单（含大小/超限标注）+ 时机守则：感情升温、深夜陪伴、纯闲聊别甩工作文件，等对方提起或自然间隙，过时的永远不发也行。
- **单轮出站上限收口在 runTurn**（同轮优先、标注其次，防旧文件挤掉新文件名额）；超限/超额提示只针对本轮实际要发的文件。
- **图片工作区 mtime 兜底扫描**：回合内新落盘的图片直接视为本轮产物（generated/ 等均可），不依赖会话事件；files/（发件盘）、memes/（表情包库）、soul/、cards/、data/ 排除；svg 不走图通道；25MB 上限与工作区白名单沿用。
- file-outbound-test 补 parseFileMarkers/matchMarkedFiles/pendingTrayFiles/前言注入断言；image-outbound-test 补兜底扫描用例（无会话纯兜底/排除发件盘与表情包库/上轮图不重发）。
### 发件盘改发送台账 + 慢提示 60s（01:05 交付幻觉事故复盘）
- **事故**：重放回合 01:05:24 开始，但 PDF 早在 01:03:14 就由后台 subagent 落盘 —— 旧 mtime 窗口（回合开始-200ms）把文件漏发，模型说「PDF 弄好了 就附在这条消息里」却只有文字（交付幻觉），用户对着「大半夜的别翻文件了 睡吧」无文件可翻。
- **发送台账语义**：`chat.sentFiles`（路径→已发 mtime，随 state.json 持久化）取代 mtime 窗口 —— 未发过的都发（后台提前/延后落盘、重放回合引用早前文件全覆盖），发过的不重发，改写后重发；7 天外的陈年旧档不自动发；台账保留最近 200 条。发送成功即 `markFileSent` 登记。
- **前言同步**：发件盘说明改为「写进去就发、发过不重发、后台排完的文件下条消息自动补发」——模型的承诺和机制行为对齐。
- **慢提示 30s→60s**：30s 阈值在一分钟级正常回合上误触发，出现「琢磨一会儿」说完 27 秒就交付的打架节奏（01:05 截图第 5 条与第 6 条的重复感）。
- file-outbound-test：台账断言（回合前落盘未发过→发、登记后不发、改写重发、超新鲜期不发）。
### 部署中断消息重放 + QQ NT 表情剪枝（00:48 截图事故复盘）
- **根因一（部署时机）**：v66 部署（23:20）杀死运行中的 PDF 回合；v70 部署（00:46）杀死「今晚喝多了」第一轮 —— 用户消息石沉大海被迫重发，\Cannot read properties of null\ 崩溃是旧实例卸载时的伴生噪音。
- **中断消息重放机制**：runTurn 记录原始用户消息（rawUserText）；dispose 时把运行中回合的消息存入 \pending-replay.json\；新实例启动 15s 后 \eplayPendingMessages\ 补跑（10 分钟内有效，文件先清空防二次中断重复）。部署/崩溃不再丢用户消息。
- **QQ NT 表情剪枝**：全量探测 0-104（face-nt-probe.mjs，发机器人自身号回读验证）—— NT 只支持 71/105 个经典 id（可怜54/亲亲52/蛋糕68 等 34 个已砍，曾致「不支持的ID 54」）。faces.js 出站表只留实测存活 id + 语义救活映射（可怜→委屈/亲亲→献吻/快哭了→大哭/爱你→爱心…16 条），死名无映射则整条剔除保持字面量。
- **sendText 降级兜底**：face 段被协议端明确拒发（failed/error，timeout 不重试防重复）→ 剥掉表情重发纯文本，内容必须到达。
- 测试：faces-test 补剪枝断言（死 id 不泄漏/救活映射/字面量）+ 拒发重发流程；smoke 补测试 16（dispose 落盘 + 补跑分发 + 文件清空）。
### 设置面板：执行模型下拉化 + 下拉闪断修复
- **执行模型/整理模型从手填 provider+模型ID 两个文本框改为目录驱动的下拉**：数据源 `/api/models`（llm 注册表实时投影，按提供商分组），与用户默认模型选择器同一套 `modelSelectHtml`；留空项分别为"跟随系统默认/跟随机器人默认"；当前值不在目录中时保留 ⚠ 兜底选项不丢配置。
- **下拉框消失过快根因修复**：看板 3s 轮询无条件重渲染用户表，开着的下拉被 `innerHTML` 直接干掉 —— 新增 `domInUse` 守卫，表内有聚焦的 select/input/textarea 时本轮跳过重渲染，交互结束下一轮自动追上（用户表每行的人格/模型下拉、档案编辑全部受益）。
- `modelSelectHtml` 支持调用方自带 style（不再双 style 属性冲突）；app.js 浏览器缓存戳改为 插件版本+启动时间戳 —— 每次部署后浏览器必取新脚本，不再吃旧缓存。
### 默认角色卡 = 伴侣（建档即装）
- **每个用户的起点卡就是伴侣**：`cardTemplate` 直接产出伴侣卡（黏人但不腻/称呼宝、亲爱的/恋人定位/碎碎念+表情包+自拍（soul/外观.md 基准）/「想你了」「抱抱」口头禅/雷区：不查岗不冷战、大事切靠谱模式、持续低落建议专业帮助），`soul/角色卡.md` 建档即注入前言 —— 不再空白等定调。
- cards/ 卡库补 `伴侣.md`（十张）；机制说明改为：**默认=伴侣卡，点名才换** —— 干正经活时自然收起黏人语气（简洁利落）但关系定位不变，只有用户明说才换卡，说"换回来"直接装回伴侣卡。
- cardReady 判定（无待定调即注入）天然兼容新默认；users-test 改断言默认伴侣卡 + 十卡清单 + 伴侣库卡关键段；smoke 反转断言（默认卡应注入、换装后新卡注入不残留旧卡）。
- 存量用户：卡仍是空模板的直接替换为伴侣卡；cards/ 幂等补伴侣卡。
### 内置角色卡库（点名即装载，零现场调研）
- 上一版要求模型首轮"看人定调"仍偏现场即兴；本版工作区 `cards/` 预播九张打磨好的角色卡：**学习导师/毒舌损友/温柔陪伴/生活管家/游戏主持/职场军师/健身教练/技术搭档/儿童模式**。
- 前言机制改为「先翻库」：用户点名角色（"你当我的XX"）→ 卡库里对得上或相近的 → **整卡复制进 soul/角色卡.md，只微调称呼等一两个字段，立刻按卡说话**——零调研零等待，不许反过来盘问用户；库里没有才现场创作，写完存进 cards/（卡库随相处自我增厚，幂等播种不覆盖用户自定义卡）。
- 每张卡与角色卡同构（性格基调/称呼/关系定位/说话风格/口头禅/常见活儿/雷区九字段），含安全边界（儿童模式全年龄向、健身教练不做医学诊断、温柔陪伴不替代专业帮助）。
- ensureUser 每消息幂等播种 → 存量用户下一条消息自动补齐卡库，无需手工迁移。
- users-test 补九卡播种/同构/幂等覆盖保护断言；smoke 补前言卡库指引断言。
### 实时角色卡（每用户自我定调）
- `soul/角色卡.md`：机器人对该用户的实时角色定位（性格基调/称呼/关系定位/说话风格/口头禅/雷区），**自己写自己改** —— 打破固定四人格（DM/游戏主持/陪伴者/生活助手）的僵化预设。
- 首轮定调：卡是空模板或明显不搭时，模型第一轮就看对方身份/需求/语气决定当什么角色（陪聊/带学习/干活/游戏/毒舌损友…），填卡并立刻按卡说话；用户改变期望（"你当我的XX"/"别这么说话"）时当场整卡重写。
- 前言注入：已定调的卡注入前言且**优先于固定人格**；空模板只注入机制说明。seedWorkspace 播种模板（含存量用户）；readCard API（16KB 上限）。
- 记忆层目录同步登记；users-test/smoke 补断言（模板播种/readCard/空卡不注入/填卡注入）。
### 垫场消息拟人化（23:06 事故截图复盘）
- 事故链：用户深夜倾诉「喝多了」→ 任务运行中触发 steer 确认「收到，我看看怎么安排。」（工单腔）→ 后台进度推送紧接「正在推进，已经跑了 3 分钟」（自相矛盾连发）。模型最终回复本身很好（共情+小黄脸+文件），问题全在中间垫场的三条系统消息。
- **steer 确认改口**：「收到，我看看怎么安排。」→「嗯，我在。」—— 闲聊倾诉与任务调整通吃，不再预设"这是工单"。
- **进度推送降噪闸门**：新增 `markOutbound`（慢提示/steer 确认/正文/跟进/进度全部打点），`checkProgressNotifications` 改为自上次对用户说话起一个周期内不推进度 —— 消灭「刚说去安排、下秒已跑 3 分钟」的打架感。
- **孤行句号**：短文案统一去掉行尾「。」（手机气泡 15 字换行会把句号单独甩到下一行）；进度文案口语化：「正在推进，已经跑了 N 分钟，弄好就回你。」→「还在弄，跑了 N 分钟了，弄好就回你」。
- smoke：测试 4 补 lastOutboundAt 重置、新增 2.5 闸门断言（刚说话不推/静默两周期才推）。
### QQ 原生小黄脸（face 段）双向支持
- 出站：模型在文字里写 `[表情:名称]`（如 `[表情:呲牙]`），onebot11 `sendText` 解析为原生 face 段与文字内联同条消息（和人打字带表情一样）；长文切块保持段落顺序；未识别名称保持字面量回显。名称表为 OneBot v11 经典 105 个 + 别名（点赞/666/哈哈/好的…），大小写不敏感。
- 入站：用户发的 face 段回显为 `[表情:名称]` 文本 —— 此前 extractMessageText 直接丢弃 face 段，用户发表情模型完全看不见。
- 其余通道（telegram/飞书/钉钉/QQ 官方）无原生表情概念，core.onMessage 对 reply 统一剥标记防字面量漏出。
- 新增 `lib/faces.js`（表+解析）；测试套件 `test/faces-test.mjs`（11→12 套件）。
- 微信表情库：无通道且微信不开放表情 API，不可行；QQ 收藏表情/商城大表情可经 NapCat `fetch_custom_face` 取 bot 账号收藏（需先在 QQ 客户端登录 bot 账号收藏），待需求再接。
### 拟人互动：先文后图节奏 + 表情包库 + 自拍人设
- **先文后图**：runTurn 发送顺序重构 —— 文字先到，停顿 1.2-2.7 秒再发图/文件（拟人节奏：人回完话才去翻照片）；失败/超限提示改为媒体之后的跟进消息；坏会话自愈提前到媒体发送之前（修复重建重跑时媒体重复发送的隐患）。
- **表情包库**：memes/ 目录（seedWorkspace 播种，新用户自动创建）；已为 onebot11:10**** 生成 8 张白猫 meme 风表情包（哈哈大笑/震惊/委屈/敬礼收到/生气鼓脸/瘫倒/比心/吃瓜，字幕渲染进图）。模型用 read_image 打开即自动发出（extractTurnImages 的 tool/call file_path 采集路径）。
- **自拍人设一致性**：前言约定 soul/外观.md 为外观基准（首次自拍前创建），每次自拍沿用同一描述只换场景 —— 同一个人在不同时刻的照片。表情包定位为调味料，禁止刷屏。
### 全格式文件传输实测 + 大小上限修正（20MB）
- 实测 15 种格式经 NapCat `upload_private_file` base64 通道全部可传：txt/md/pdf/docx/xlsx/pptx/mp3/wav/aac/m4a/flac/mp4/avi/mkv/zip（样本见 `test/make-format-samples.mjs`，OOXML 三件套为结构完整可打开文件，音视频为容器头合规传输桩）。
- 大小阈值实测：1MB 3.4s、5MB 5.7s、10MB 9.1s、20MB 11.9s 全部成功；**50MB 静默丢弃（300s 无响应）**。网关上限从 50MB 收紧到 **20MB**，超限/超额（>5 个）文件不再静默跳过，进 `skipped` 并由 runTurn 生成文字说明（「太大发不动」「一次最多 5 个」）。
- 前言同步告知模型 20MB/5 个限制，引导大文件主动拆分压缩。
- 探针工具：`test/file-format-probe.mjs`（逐格式发送计时）、`test/make-format-samples.mjs`（样本生成）。
### 文件出站（发文档给用户）
- 用户要文档时机器人此前只能把长文糊进聊天（模型还误以为通道不支持发文件）。新增**发件盘机制**：前言约定成品写进工作区 `files/` 目录 → 本轮新写入的文件（mtime 过滤，≤50MB，≤5 个）回合收尾自动作为附件发出。
- onebot11 `sendFile`：`upload_private_file`/`upload_group_file` + base64://（NapCat WSL 容器读不到宿主路径，base64 唯一可靠，实测通过）；telegram `sendDocument`；其余通道存根降级 + 文字提示。
- **修复 sendJson 计时器泄漏**：响应到达后未清超时定时器（原 10s 无感，文件上传的 120s 超时会拖住进程事件循环 2 分钟）—— 响应即 clearTimeout + unref。
- seedWorkspace 播种 `files/` 目录；前言新增交付物发送说明（禁止长文糊屏）；SPEC 7A.2 更新。
- 新增测试套件 `test/file-outbound-test.mjs`（4 组），package.json 注册（10→11 套件）。
### 稳定性修复：僵尸连接看门狗 + 回合挂死防护 + 前言版本生效（2026-09-05 事故复盘）
- 事故：18:13-22:06 机器人对用户消息静默无响应 3.5 小时。根因链：① 系统代理故障（clash EACCES）后 onebot11 的 WS 变僵尸（状态 connected 但事件断流），无看门狗自愈；② 一次 LLM 502 后 `whenIdle` 永不 resolve，封卷摘要链挂死并占住 `_consolidations` 锁，后续整理全部被挡。
- **onebot11 入站看门狗**：连接后 30s 周期检查，90s 无任何入站帧（NapCat 心跳 30s，3 次未达）判定僵尸，强制断开走正常重连（stop 时清理）。
- **awaitIdleSafe**：`whenIdle` 挂上 agent/status idle 迁移看门狗 —— 驱动报错不发 turn/end 时，idle 后 10s 宽限仍不 resolve 就强制放行，回合/整理/封卷链不再永久挂死。runTurn、记忆整理、封卷摘要三处全部接入。
- **前言版本 reanchor**：`PREAMBLE_V` = import cache-buster；部署版本变化 → 粘性会话下轮自动重注入前言（含 PROFILE 档案摘要）。修复「新语气约束要等 64 轮会话轮换才到达老会话」的缺口（chat.preambleV 持久化）。
- 图片发送失败降级提示口语化；新增诊断探针 `test/napcat-probe.mjs`（WebUI 登录态）、`test/onebot-probe.mjs`（OneBot get_login_info 直连）、`test/onebot-send-probe.mjs`（发送链路）。
- 冒烟用例 15：whenIdle 挂死看门狗放行、正常 resolve 不等待事件、无 ctx.on 回退、preambleV 首次 true/重复 false。
### 语气强制层 v2（口语化研究报告落地）
- 依据 `docs/colloquial-style-research.md`（40 条验证引用：语域理论/Biber 多维分析/LCCC 每轮 6.8-8.4 词/句号负面化实验/RLHF 长度与谄媚偏差/否定指令逆标度）重写前言语气约束为三层：**正面说话方式块**（拆条/省略/标点减法/语气词/情绪优先/有立场/不装人界线）+ **硬禁令词表**（markdown/总结套话/客服话术/作为AI/emoji 门面/多重道歉）+ **few-shot 好/坏对照**（3 组：汇报/出错/共情）。
- **拆条架构化（sendReplyBurst）**：最终回复按空行分段依次发送（600ms 间隔，≤6 段），模拟真人连发短消息；代码围栏/单段/超限整条发送。空回合兜底文案口语化（「咦，这轮没接上话，再发一次试试？」）。
- 冒烟用例 13 断言更新（三层块+装人界线）+ 新增用例 14（拆条/围栏保护/单段/超限）。
### 语气强制层（口语化，去 AI 味）
- **网关消息全部去图标腔**：18 处用户可见消息（未授权/排队/慢提示/里程碑/进度/出错/命令回复等）去掉 ✅⏳📊📋🛑👀⛔❌🤖 状态图标并口语化改写（如「⛔ 未授权。请联系管理员开通」→「你还不在名单里，现在聊不了。你的账号标识是 xxx，找管理员开通一下」）。
- **模型侧约束收紧**：默认不发 emoji，尤其禁止拿 emoji 当消息开头装饰门面（✅⏳📋👀 一律禁止）；偶尔真情实感带一个常用 emoji 可以，但不是常态。
- /status 的 todo 显示从内部格式 `⏳2 ✅3` 转为人话 `3/5`（todoHuman）。
- 测试硬断言：进度消息含状态图标即失败；todoHuman 换算正确性。
### 联络官架构（自进化关注追踪 + 中途消息意图分流）
- **关注事项追踪**（`data/focus.md`，新记忆层）：登记用户某段时间特别关注的事（考试/求职/项目/健康…），每条含主题/背景/最近进展/热度（hot≤3 天 / warm 本月 / cold 更久）/下次跟进建议。机器人对话中发现新关注随手登记；热度高且多日未聊到的事在合适时机**主动问一句进展** —— 不需要用户反复叮嘱。整理子代理新增第 6 步治理：提炼/更新关注、调热度、超 30 天未动的蒸馏进 logbook 后删除。
- **主动状态预测**：每轮前言要求先推断用户当下状态与需求（忙/累/兴奋/低落、在赶什么在等什么）再决定回应节奏与温度。
- **中途消息意图分流（steer）**：任务运行中用户插话，不再一律排队到下一轮 —— 改用 `agent.steer()` 注入**当前运行步**，由机器人自行判断意图：A 对当前任务的调整意见 → 当场改方向；B 无关新任务 → 派 subagent 子代理执行，不打断手头工作（无子代理工具则记下接着做）；C 闲聊/催问 → 简短回应不中断。steer 不可用时自动退回旧排队逻辑。
- **联络官模式**（`liaisonMode`，默认开，面板可关）：主会话 = 常驻对话伙伴（聊天 + 派活 + 盯进度 + 汇报），重活优先派 subagent 子代理，自己保持轻快响应；小任务/无子代理工具时直接做，不为派而派。
- 播种：新用户工作区自动创建 `data/focus.md` 模板；既有用户由整理子代理按模板补建。
- 测试：冒烟用例 13（steer 注入含 A/B/C 框架与原文、退回排队路径、联络官前言开关）；users-test 补 focus.md 播种断言。
### 联络官式汇报与规则治理（人话进度 / 里程碑 / 全局规则 / 整理模型）
- **人话进度汇报**：长任务周期性进度消息从技术遥测（任务 id · 工具调用 N 次 · 正在 pwsh(...)）改为人话 —— todo 进度（`已完成 M 项、还剩 N 项`）+ 最近助手输出尾部摘要（脱宿主路径、80 字截断）。**顺带修掉 currentTool 泄露内部工具名给终端用户的问题**（保密层）。
- **里程碑汇报**：todo 从「有未完成」翻转为「全部完成」且本轮已运行超 1 分钟（短任务不打扰）时，主动发一条「✅ 阶段进展：这批 N 项小任务都完成了，我继续往下推。」。
- **整理模型独立配置**（`consolidationModel`）：记忆整理是机械活，面板可指到便宜模型跑；留空跟随机器人默认模型（不继承用户专属/全局用户模型，上版行为保持）。
- **全局规则**（`globalRules`）：管理员在面板维护一份规则文本（≤2000 字符生效），注入每轮提示词前言，对所有用户所有人格生效、优先级最高 —— 策略即代码的轻量版，适合统一回复风格与安全规范。
- 面板「通用设置」新增：整理模型 Provider/ID 两项 + 全局规则文本域；冒烟测试新增用例 12（人话进度不含工具遥测/宿主路径、里程碑触发与短任务不触发、全局规则注入、整理模型覆盖优先级）。
### 长期治理（成年累月防膨胀）
- **记忆归档治理**：记忆整理子代理新增第 5 条规则 —— soul/moments.md 超过 120 行时，最旧条目蒸馏为 soul.md「历史里程碑」一行总结后删除，moments 保持 ≤120 行；PROFILE.md / soul.md 各 ≤4KB 软限不变。
- **粘性会话轮换**（users.sessionRotateTurns，默认 64，0=关闭）：同一用户会话累计 N 回合后，在记忆沉淀完成时静默换新会话 —— 上下文连续性由 PROFILE/soul 记忆层重新锚定（轮换后首轮自动重新注入档案摘要），旧会话事件日志封存磁盘不再增长。防单会话 JSONL 随年限无限膨胀（磁盘 + resume 载入成本）。
- **对话日志（data/logbook.md）**：轮换封卷前，旧会话把它这一程的对话按日期写成摘要日志（## YYYY-MM-DD 小节 + 每主题一行）追加进用户文件夹 —— 三年后问「那天我们聊了什么」，新会话按日期查日志即可回忆；只追加不改写，整理子代理对其只读。
- 面板「通用设置」新增轮换阈值输入；用户表格补「模型」列表头。
- 说明：MD 记忆层本就是蒸馏摘要（非聊天记录本体）—— 原始对话存 DSH 会话日志（JSONL），由上述轮换机制治理；每轮注入上下文的只有人格设定 + 摘要片段（≤1500 字符），不随年限增长。 - 2025-09-03

> **适配 DSH：0.1.2-alpha.4**（实测版本）

### 新增（按用户隔离：专用文件夹 + 人格 + 权限 + 自进化）
- **每用户专用文件夹**：用户首次发消息自动建档 —— `<dsh-home>\bot-gateway\users\<来源-账号>\`
  下预置 `PROFILE.md`（自进化认知档案）+ `data/`（数据库：游戏进度/记账/日记）
  + `skills/`（技能包：剧本/玩法/检查单，可由机器人为用户定制）。
  **升级即预建档**：历史粘性会话在插件启动时批量建档（面板立即可见，可在
  用户下次发消息前预配人格/封禁）。
- **工作区播种**：受限人格的实际工作区与专用文件夹不一致时（历史粘性
  会话沿用旧日期文件夹），自动向实际工作区播种 PROFILE.md/data/skills ——
  人格自进化指令在任何工作区都不落空。
- **文件权限硬限制在专用文件夹内**：受限人格的会话经 DSH 原生沙箱机制锁定
  （会话事件 `sandbox/mode: workspace-write`，可写根 = 会话不可变 cwd = 用户文件夹；
  审批策略 `approval/policy: never` —— 远程 IM 用户无法响应审批弹窗）。零 npm
  依赖内联实现（对齐 dsh-sandbox-policy / dsh-user-approval 的写入路径）。
  `--cwd`/`/cwd` 对受限人格自动拒绝；普通人格下 DSH 会话的 cwd 遵循
  workspace-write 沙箱根 = 会话工作目录 = 用户专用文件夹，离开即拒。
- **六种人格预设**（管理面板「用户」页下拉即切，下一条消息生效）：
  🎭 剧本杀主持人 · 🎮 小游戏 · 💌 伴侣 · 📅 生活助手 · 🛠️ 全能助手（默认）·
  👑 全局管理员（唯一无沙箱人格，可指定任意工作目录，慎用）。
  每种人格 = 角色设定提示词（每轮注入）+ 沙箱模式。
- **自进化**：人格提示词内置「自进化机制」指令（先读 PROFILE.md、发现新
  偏好/习惯/重要信息即更新，data/ 与 skills/ 按需读写）；新会话首轮注入
  档案摘要（≤1500 字符）即时锚定用户认知。
- **管理面板「用户」页**（GUI 设置 → 机器人网关 → 👥 用户）：
  用户列表（来源/账号/昵称/人格/状态/文件夹/最后活跃）+ 人格切换 +
  封禁/恢复 + 档案在线编辑（PROFILE.md 直接查看修改）+ 工作区重置
  （解除粘性会话绑定，下一条消息按当前人格重新供给）。
  通用设置页新增「新用户默认人格」下拉（users.defaultPersona）。
- 新增 4 个 API：GET/POST `/api/users`（列表/更新/重置）、GET/POST
  `/api/users/profile`（档案读写）。
- 用户档案存储 `users.json`（与 state.json 同目录，tmp+rename 原子写、
  30s 节流持久化、损坏容错回空表）；`lib/users.js` 独立模块。

### 新增（灵魂记忆 · 子代理自进化 · 免打扰回复）
- **灵魂记忆层 soul/**：每用户文件夹新增 `soul/soul.md`（情感基调、关系
  里程碑、相处备忘 —— 记"感觉"，与 PROFILE.md 记"事实"互补）+
  `soul/moments.md`（重要时刻时间线，按「YYYY-MM-DD 一行要点」追加）。
  自进化指令同步分层：情感类信息记 soul/，事实类记 PROFILE.md。
- **用户数据根目录可指定（users.dataRoot）**：通用设置页可配置所有用户
  专用文件夹的存放位置（如 D:\bot-users）；修改保存时自动把旧目录数据
  递归拷贝到新位置，**原目录保留为备份，绝不丢数据**。
- **记忆整理子代理**：关键时机后台拉起一次性子代理（工作区=用户文件夹，
  强制最小权限 workspace-write + never），重组 PROFILE.md、维护 soul/、
  把溢出细节归档进 moments.md，并控制各文件 ≤4KB。触发时机：
  ①人格切换（面板切换即触发，按新人格重组记忆）②每 8 回合周期性沉淀
  ③PROFILE.md 超 6KB ④面板「✨ 整理」手动触发。单用户串行、不进任务
  列表、不发通知、不打扰对话；完成状态在用户页人格栏显示徽标。
- **免打扰回复**：进度提示改为 8 秒延迟通知 —— 闲聊/短问答几秒内完成，
  期间零提示直接回复；只有长任务才补一条「⏳ 这个要花一会儿」。

### 新增（宿主保密 · 机器档案精简）
- **对远程用户全面保密宿主环境**：每轮提示词注入保密指令 —— 不披露运行
  平台/框架/实现/内部路径/系统结构/文件布局/其他用户数据；被问"你是什么/
  怎么实现的"答"你的智能助手"；工具报错中的宿主路径与系统信息不得原文
  转述；工作区之外的宿主文件不探测不罗列（沙箱已硬隔离，指令再兜底）。
  机器人能力（联网查资料、整理文档、写代码等）不受限。
- **用户侧消息脱敏**：未授权提示不再暴露看板 URL / allowUsers 机制；任务
  错误回复通用化（详细信息只进本地日志）；`--cwd`/`/cwd` 对受限人格只显示
  文件夹名不回显宿主绝对路径；/status 移除工具调用与最近工具行（内部
  能力结构不外泄）。
- **核心档案模板精简为机器指令风格**：PROFILE.md / soul.md / moments.md /
  data / skills 的 README 均改为「标题 + 单行 HTML 注释（维护规则）+
  扁平元数据行」—— 只需机器理解，无需人类可读解释。存量旧模板由记忆
  整理子代理在下轮重组时自然迁移。

### 新增（意图感知：无需命令的自然对话）
- **意图优先指令**：每轮前言指示 agent 先判断消息意图再响应 —— 闲聊/问答
  直接简洁回答（不调工具、不建文件）、情感倾诉先共情、游戏/娱乐按人格
  投入互动、生活服务给可执行建议、复杂任务才进入执行+摘要模式；拿不准
  按最自然理解直接行动，不让用户学习命令。
- **拟人化通知**：回合启动通知从「▶️ 开始执行」改为轻量「💬 收到，处理中…」；
  运行中排队提示拟人化。纯文本路由本就全自动（无任务自动新建/运行中排队/
  空闲续聊），命令全部降级为可选高级工具（/help 文案同步更新）。

### 变更
- `/cwd` 与 `--cwd` 对非管理员人格礼貌拒绝并说明原因；粘性会话绑定逻辑不变。
- 模块缓存版本 V=25（全部 lib 统一，历史 ?v=19 残留一并清除）。

### 验证
- 新增 `test/users-test.mjs` 12 用例（人格表/建档幂等/持久化/更新校验/档案
  回环与上限/会话事件契约/文件夹名边界/默认人格/多用户隔离/损坏容错）。
- 8 组离线测试全绿；实机 0.1.2-alpha.4 冷启动双适配器在线，用户 API 就绪。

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
