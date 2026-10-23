# conhost 常驻燃烧修复审计（2026-10-23）

> 缺陷等级：P0（性能/资源）｜ 影响版本：0.3.0 ~ 0.3.9-beta 的 WSL 模式 ｜ 修复版本：**0.3.10-beta**
> 本文件是修复方案与验收证据的存档，按「现象 → 归因 → 方案 → 验证 → 回滚」顺序记录。

## 1. 现象

WSL 模式下 NapCat 会话由一个 `conhost.exe --headless` 托管。该 conhost 常驻吃 **19%~37% 单核**，
开机后一直存在、不随启动风暴退去：

| 观测项 | 数值（2026-10-23 实测） |
|---|---|
| 单窗口 CPU（10s/20s/30s 三档，多轮） | 19.1% ~ 33.2% 单核 |
| 全生命周期均值 | 431.08s CPU / 26.4min = **27.1%** 单核（≈0.27 核） |
| 全机 16 个 conhost 合计 | 239.1s，其中 **238.8s（99.9%）来自这一个** |
| 对照：DSH 后端自己的 conhost | 24.7min 累计 **0.16s = 0.01%** |
| 父进程 | 已退出（detached 孤儿），仍在烧 |

## 2. 归因（三步控制实验，均可复现）

### 2.1 conhost 的 CPU 与控制台输出量成正比（不是空转忙等）

同一 distro、同一控制台几何，只改会话输出量：

| 组 | conhost PID | 采样窗口 | CPU 增量 | 单核占比 |
|---|---|---|---|---|
| 静默会话（`sleep`） | 16576 | 30.01s | **0.0000s** | **0.00%** |
| 灌流会话（400 万行 ≈70.9MB） | 1840 | 25.57s | 1.438s | 5.62%（峰值 31.25%） |
| 灌流后静默（同一 PID） | 1840 | 10.00s | **0.0000s** | **0.00%** |

结论：`--headless` 本身不空转；**输出量就是 CPU 量**。生产里 NapCat/QQ 的所有日志都灌进
`conhost --headless` 承载的 pty（`/dev/pts/0`），而没有任何进程读它 → conhost 持续格式化
并滚动屏幕缓冲区。同负载下「生产同款 spawn（detached + stdio:'ignore'）」的单位输出 CPU
是「管道 stdio」的 **3.5 倍**（2.19µs/行 vs 0.63µs/行），正好复现生产 25~37%。

### 2.2 双引号会让命令在宿主重解析时被截断

在命令里写 `">>$L" 2>&1` 时，经 `conhost --headless` 承载的命令行会在第一个 `"` 处被截断：
现象是「日志目录建了、日志文件没建、wsl.exe 2s 内退出」。

### 2.3 `$` 会在 `wsl.exe → bash` 边界被提前一轮展开

| 探针（在发行版内实跑） | 实际输出 | 说明 |
|---|---|---|
| `X=abc; echo L=$X` | `L=` | `$X` 在赋值生效前已被外层展开 |
| `echo literal-$-sign` | `literal-hBcsign` | `$-` 被展开成 bash 选项串 |
| `echo A; echo B >> /tmp/zz.log; echo C` | `A`,`C`；zz.log=`B` | 分号/重定向仍由目标 shell 正确处理 |

所以入口命令必须**不含 `$`、不含双引号**。

### 2.4 常驻 wsl.exe 不能改成「启动即退出」

`setsid nohup bash entrypoint.sh &` 后立刻退出 wsl.exe，发行版内的进程会被 WSL 回收
（实测 `sleep 240` 随之消失）。因此这个常驻 `wsl.exe` 既是托管句柄、**也是发行版的保活者**，
必须保留 —— 但它可以不经 conhost。

## 3. 修复方案（0.3.10-beta）

| # | 变更 | 位置 |
|---|---|---|
| 1 | `spawnWslHidden()`（conhost --headless 宿主）→ `spawnWslDetached()`：直接 `spawn('wsl.exe', …, { detached:true, stdio:'ignore', windowsHide:true })`，`windowsHide` 走 `CREATE_NO_WINDOW` → **不弹窗、也不创建 conhost** | `lib/napcat-process.js` |
| 2 | 入口输出落盘 + 定长轮转：`cd <cwd> && exec <entry> >>/var/log/napcat/console.log 2>&1`，超 8 MiB 由 `find … -size +8388608c -exec mv -f {} {}.1 \;` 滚成 `console.log.1` | `buildWslEntryCommand()` |
| 3 | 命令去掉 `$` 与双引号；`logPath` 加 `[/A-Za-z0-9_.-]` 白名单，不合规直接抛错（不静默降级） | `buildWslEntryCommand()` |
| 4 | 启动日志补上控制台日志路径，便于运维定位 | `startWslNapcat()` |

保留的取舍：**仍然只用 WSL 内置能力**（不引入 systemd 服务、不写 `/etc/wsl.conf`、不建计划任务），
避免为一个会话托管引入需要 root 持久化配置的机制；代价是保活者（一个 6.3 MB、0% CPU 的 wsl.exe）仍在。

## 4. 验证

| 项 | 命令 | 结果 |
|---|---|---|
| 语法 | `node --check`（lib 全部 + 新测试） | 通过 |
| 契约单测 | `npm run test:wsllog`（含 `DSH_TEST_WSL=1` 的发行版 `bash -n`） | 通过（含 6 条静态守卫） |
| 真机验收 | `npm run test:wsl-acceptance`（terminate → 按生产参数重启 → 观测 40s） | **通过** |
| 装包验证 | `npm pack` → `npm install <tgz>` 到 dsh-home → 校验版本与 SHA256 | 版本 `0.3.10-beta`，`napcat-process.js` SHA256 与源码一致 |

验收实测（40s 窗口）：

```
[4] 承载本 distro 的 conhost: (0 个 ✅)
[5] wsl.exe CPU: 0.02s → 0.02s / 40s = 0.00% 单核
[6] /var/log/napcat/console.log: 13093 → 13420 字节   ← 重定向生效
[7] 监听端口: ::1:3001 / 127.0.0.1:6099               ← 机器人在线
```

修复前：`conhost` 1 个常驻 0.27 核 + 日志无处可查；修复后：`conhost` 0 个、托管进程 0.00% 单核、日志可 tail。

## 5. 回滚

```powershell
# 插件回滚（旧版实体目录已备份）
Move-Item 'C:\Users\lcl\AppData\Roaming\DSH Desktop\dsh-home\node_modules\dsh-bot-gateway' '...\dsh-bot-gateway.new' -Force
Move-Item 'C:\Users\lcl\AppData\Roaming\DSH Desktop\dsh-home\dsh-bot-gateway.bak-20261023' '...\dsh-bot-gateway' -Force
# 或改回 package.json 的 0.3.9-beta.tgz 后 npm install
```

## 6. 遗留 / 已知边界

1. **必须重启 DSH 后端才会生效**：插件是宿主内 ESM 模块，替换 `node_modules` 不热更新。
   当前运行中的后端仍是旧代码；一旦用户从 UI 触发「启动 NapCat」，会用旧路径再造一个 conhost。
   （本次验收会话由测试脚本按新参数启动，与旧内存代码无关，故当前是干净的。）
2. 会话托管仍依赖「常驻 wsl.exe」这一隐式契约；若将来 WSL 变更保活行为，需要重新验证（`test:wsl-acceptance` 即为此设）。
3. 未做「孤儿 conhost 追踪/回收」：`terminate` 会连带回收 conhost（实测 1s 内消失），暂无累积证据。
