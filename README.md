# dsh-perf — DeepSeek Harness 性能侦测台

> 给 DSH 装一台体检仪器：**进程级 / 系统级 / 硬件级三层采样**，agent 用 `perf_*` 工具直接查，
> 人看窗口底栏一行（点开是自托管面板 `/perf/panel`），脚本 `GET|POST /perf/*` 拿同一份数据。
>
> **前端只有一行状态条**：DSH 内挂 `shell.bottom`（`client.js`，约 11 KB，纯 ASCII），完整数据由插件自己吐 HTML
> 到 `/perf/panel`，不经过宿主前端模块系统。宿主侧只用到 `dsh.client` 声明与 `slots` / `tools` / `webServer` 三个 service。

`v0.2.5` ｜ Windows x64 ｜ **零运行时依赖**（引擎是原生 exe）｜ DSH 全家 6 个进程工作集合计约 1.8 GB（随负载浮动），插件自耗约 1.2% 逻辑核

---

## 30 秒速览

**是什么** — 三层采样：进程内（事件循环延迟、工具与每轮开销归因）、进程级（约 190 个进程 × 8 维度，直查 Win32，随系统负载浮动）、硬件级（温度 / 功耗 / 显存 / GPU 利用率）。

**谁在用** — agent 调 13 个 `perf_*` 工具；人看底栏一行或 `/perf/panel`；脚本打 `/perf/*`。三者同一份数据。

**它回答什么**

| 问题 | 数据来源 |
|---|---|
| 怎么这么卡 | 这轮慢在模型还是工具（`perf_turns`，含**进行中**这轮） |
| 谁在吃资源 | 全机进程排名 + 父 PID（`perf_procs`） |
| 改完省了没 | 两版硬碰硬（`perf_trace` + `perf_compare`） |
| GPU 在干什么 | 温度 / 功耗 / 利用率 / 显存（`perf_procs` 的 `hw` 段） |
| DSH 整体吃多少 | 底栏 `ds`（6 个进程合计）——别用 `main-thread`，那只是一个线程 |

**装（先跑第 0 步）**

```powershell
# 第 0 步：环境预检（只读，装之前就能跑）
powershell -NoProfile -ExecutionPolicy Bypass -File diagnose.ps1 -Port <宿主端口>

# 方式一：DSH 插件页 → Add plugin → 选本目录
# 方式二：从仓库装
dsh plugin --profile web add https://github.com/LinLVEO/dsh-perf/archive/refs/heads/main.tar.gz
# 方式三：npm
dsh plugin --profile web add @linlveo/dsh-perf
```

**体积真相（别被 31 KB 误导）**

| 组成 | 体积 | 谁写的 |
|---|---|---|
| 采集引擎 `perfcore.exe` | **31 KB** | FLINT_CHAN（纯机器码，零运行时） |
| 硬件桥 `HwBridge.dll` | **5.9 MB** | C# + LibreHardwareMonitor（第三方，压不掉，占整包 90%+） |
| 整个安装包 | **6.2 MB**（npm 包 gzip 后 2.9 MB） | |

**代价** — 引擎启动常驻约 28 MB，常驻内存随时间增长（已知问题，见 §十一）；实测自耗约 1.2% 逻辑核；CPU 温度需提权（Ring0）；只支持 Windows x64；磁盘 IO 与网络吞吐刻意不采。

---

## 一、它回答四类问题

| 问题 | 谁答 |
|---|---|
| 「今天怎么这么卡？」——是模型慢、工具慢，还是别的程序在吃资源 | `perf_turns` → `perf_procs` |
| 「这个工具为什么老超时？」——具体哪一次、多重、哪个会话 | `perf_slow` |
| 「改完到底省了多少？」——同场景两版硬碰硬 | `perf_trace` + label → `perf_compare` |
| 「机器热不热、GPU 在干什么？」 | `perf_procs` 的 `hw` 段 |

---

## 二、三层数据来源（这是可信度的基础）

| 层 | 采集者 | 手段 | 刷新 |
|---|---|---|---|
| **进程内** | 插件自己（Node） | `perf_hooks` 事件循环延迟、`process.memoryUsage`、句柄计数、工具/轮次事件 | `tickMs`（默认 1000 ms） |
| **进程级 / 系统级** | `engine\perfcore.exe`（FLINT_CHAN 写的 **31 KB** 原生 exe） | `CreateToolhelp32Snapshot` + `GetProcessTimes` + `psapi` + `GetSystemTimes` | 配置 `engineIntervalMs` 默认 500 ms；实测受硬件快照限制约 **1.2 s/轮**，其中进程扫描 **1~16 ms** |
| **硬件级** | `engine\HwBridge.dll`（LibreHardwareMonitor 编成的原生 DLL）+ PDH | ADL / PDH 计数器 / Ring0 MSR（需提权） | 同引擎 |

为什么不用 Node 自己去 `wmic` / `tasklist`：**那会让被测对象变成测量者本身**——起子进程测开销，测出来的开销就是测量者本身。
所以进程级数据全部走一个常驻原生引擎，插件只读它落盘的快照。

---

## 三、能力矩阵

| 指标 | 可用 | 来源 | 备注 |
|---|---|---|---|
| 每进程 CPU%（逻辑核 / 0.001% 精度） | ✅ | toolhelp32 + GetProcessTimes 差分 | 约 190 个进程，8 个维度 |
| 每进程 工作集 / 私有字节 / 句柄 / 线程 / 父 PID | ✅ | psapi + kernel32 | |
| 全机 CPU% / 核数 / 内存 / C 盘 | ✅ | GetSystemTimes / GlobalMemoryStatusEx / GetDiskFreeSpace | 与真值逐位对上 |
| 事件循环延迟 p50 / p99 / max、定时器漂移 | ✅ | `perf_hooks.monitorEventLoopDelay` | 本进程视角 |
| 每轮 wallMs = toolMs + modelMs | ✅ | 订阅 `turn/*` `tool/call` 事件 | 判断「慢在模型还是工具」 |
| 每工具耗时 p50 / p90 / p99 / 失败数 | ✅ | 同上 | |
| GPU 温度 / 功耗 / 显存 | ✅ | HwBridge（LHM） + PDH 显存计数器 | |
| **GPU 利用率** | ✅ | **PDH 数组式计数器**（见 §七） | 口径同任务管理器 |
| CPU 温度 / 频率 / 功耗 | ⚠️ | Ring0 MSR | **需提权**（以管理员身份启动 DSH）；未提权时读到 0 |
| 磁盘 IO / 网络吞吐 | ❌ | — | 刻意不采，避免污染测量 |
| FPS | ⚠️ | PresentMon/RTSS 通道 | 未启用（只在跑游戏时有意义） |

---

## 四、安装

> ### ⚠️ 第 0 步（必做）：先跑环境诊断，再安装
>
> ```powershell
> cd <插件目录>
> powershell -NoProfile -ExecutionPolicy Bypass -File diagnose.ps1
> ```
>
> 它只做只读检查，**不依赖插件是否已经装好**，装之前就能跑。检查六件事：
>
> | 检查 | 不通过会怎样 |
> |---|---|
> | 平台是不是 Windows | 采集引擎是 win32 exe/dll，别处跑不了 |
> | 宿主装在哪、**版本是多少** | 版本不在 `engines.dsh` 范围内 = 本插件不适配，别装 |
> | 插件文件是否齐全（含引擎/DLL 体积） | 缺文件时工具能注册但采不到数据 |
> | profile 的 `cordis.patch.yml` 有没有挂载行 | 没挂载 = 装了也不生效 |
> | `node_modules` 能不能解析这个包 | 解析不到 = 装载失败 |
> | （加 `-Port <端口>`）端点通不通 | 后端没起来 = 只有文件没有服务 |
>
> **退出码**：`0` 环境满足 / `1` 有阻断项（别装，先修）/ `2` 可用但有警告。
>
> 最容易被这条挡住的是**宿主版本**：本插件的验证范围目前只覆盖 `0.2.2-rc.3`，
> 声明范围写的是 `>=0.2.0 <0.3.0`，但没测过的版本不保证。诊断脚本会直接给出结论
> 「宿主 X 不在声明范围 Y 内」——看到这句就先别装。

### 方式 A：作为 bundle 装（推荐）

```powershell
# 在 DSH 桌面端「插件」页选本地 bundle，或：
dsh plugin --profile web add <本目录>
```

`package.json` 里的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，装好即自动接管配置。

### 方式 B：目录链接 + 配置注入（开发/自用）

> 注意挂载名要写成 **带 scope 的完整包名** `@linlveo/dsh-perf`：
> 宿主按 manifest 的 `name` 给前端模块编 id，patch 行名、目录名、manifest name
> 三处不一致时，后端能起、**前端会静默不出现**。

```powershell
# 1) 把插件目录链进 profile（目录名必须等于包名）
New-Item -ItemType Directory -Force "C:\Users\<用户名>\.dsh\profiles\desktop\node_modules\@linlveo" | Out-Null
New-Item -ItemType Junction `
  "C:\Users\<用户名>\.dsh\profiles\desktop\node_modules\@linlveo\dsh-perf" `
  -Target "E:\dsh-plugins\dsh-perf"

# 2) 在 profile 的 cordis.patch.yml 里追加
# - insert:
#     - id: perf-probe
#       name: '@linlveo/dsh-perf'
#       config:
#         tickMs: 1000
#         engineIntervalMs: 500
```

改完 **保存即热重载**（配置层面）。⚠️ 但改动 `host.js` 这类 Host 模块代码，**必须重启宿主** 才生效——热重载只认配置变化。

> **停用也走这里**：把 `perf-probe` 那一段注掉再重启。
> **不要用插件管理页去 disable/ban 第三方插件** —— 它会按自己认识的记录重写
> `cordis.patch.yml`，把手工添加的 `insert` 段全部清除（观察到的实例：3785 B → 661 B，六个插件同时掉线）。

### 版本适配

| 宿主版本 | 状态 | 依据 |
|---|---|---|
| `0.2.2-rc.3` | ✅ **实机验证** | 长期运行验证；175 条断言（引擎在跑时另有 7 条活体快照断言）+ 实机端点巡检 |
| `0.2.2-rc.4` `0.2.2-rc.5` | 🟡 契约审计通过，未实机冒烟 | 官方升级指南 rc.3→rc.4→rc.5 只有两条无关变更（DeepSeek 拒答错误码改名、网页搜索默认提供方）；`session/event` 签名、`dsh.client` 声明、`slots` 机制三处契约逐字未变 |
| `0.2.3-alpha.*` | ⚪ 未审计 | alpha 线，随时可能变 |
| `< 0.2.0` 或 `>= 0.3.0` | ❌ 不在声明范围 | `engines.dsh` 不覆盖；诊断脚本会直接报出来 |

**rc.5 的额外提醒**：契约面不是问题，但社区已报它在运行态反复崩溃（未捕获
`fetch ECONNRESET` → `process.exit(1)`）。「能跑」和「该升」是两件事，官方修复版出来前别升。

跑一遍诊断就知道自己处在哪一格：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File diagnose.ps1 -Port <宿主端口>
```

### 诊断与自检（出问题先看这里，别猜）

**两个层次，各管一段：**

| 层次 | 手段 | 什么时候用 | 依赖插件已加载吗 |
|---|---|---|---|
| **安装前 / 完全跑不起来** | `diagnose.ps1` | 装之前预检、插件整个不出现、宿主换过版本 | **不依赖**（只读检查） |
| 装好之后 | `GET /perf/diag` | 功能不达预期、想知道降级了什么 | 依赖 |

**`diagnose.ps1` 检查七件事**（只读，不改任何东西）：

| # | 检查 | 不通过意味着 |
|---|---|---|
| 1 | 平台是 Windows x64 | 引擎是 win32 exe/dll，别处跑不了 |
| 2 | 宿主装在哪、**版本多少** | 找不到 = 装错地方或进程名不同 |
| 3 | 版本是否落在 `engines.dsh` 内 | **最常见的不适配原因** |
| 4 | 七个关键文件是否齐全（含体积） | 缺引擎 = 只有进程内数据，没有硬件数据 |
| 5 | profile 的 `cordis.patch.yml` 有没有挂载行 | 没挂载 = 装了也不生效（被重置过） |
| 6 | `node_modules` 能不能解析包名 | 解析不到 = 装载失败 |
| 7 | （`-Port` 时）`GET /perf/diag` 通不通 | 后端没起来 |

退出码：`0` 满足 / `1` 有阻断项（先修再装）/ `2` 可用但有警告。

**`/perf/diag` 三种形态，同一份数据（不会互相打架）：**

| 形态 | 给谁 | 看什么 |
|---|---|---|
| `GET /perf/diag` → JSON | agent / 脚本 | `plugin` `host` `versionGate` `deps` `attribution` `eventProbe` `gaps` |
| `GET /perf/diag?format=text` | curl | 同一份数据的中文文本 |
| `tmp\诊断报告.txt` | 人 | 结论 → 环境 → 依赖面 → 降级项 → **常见原因 → 怎么办** |

**降级 ≠ 坏掉**：`degraded: true` 只说明有项能力没拿到。`gaps[]` 里每条都写了原因和影响，例如
`webServer` 缺失时工具仍可用，只是面板与端点不可用。

**插件彻底起不来时**：`apply` 外面包了一层 catch，会先写 `tmp\诊断报告.txt`
（中文原因 + 三条怎么办 + 完整堆栈），再抛出——不会静默消失。

### 配置项（`cordis.patch.yml` 的 `config`）

| 键 | 默认 | 作用 |
|---|---|---|
| `tickMs` | `1000` | 进程内采样间隔（250 以下自身就成开销源） |
| `retainSec` | `900` | 内存里保留多少秒序列（≈ 近 15 分钟） |
| `maxSamples` | `1000` | 每个工具保留多少耗时样本（分位如实算，不近似） |
| `slowToolMs` | `800` | `perf_slow` 的默认阈值 |
| `turnWindow` | `20` | 快照里带多少条最近轮次 |
| `engineIntervalMs` | `500` | 引擎写快照的间隔（毫秒）。这是**配置值**，不是实际节奏：单轮先扫进程（1~16 ms），其余时间花在硬件快照上，实测约 **1.2 s/轮**，自耗约 **1.2% 逻辑核**；调小这一项不会按比例变快 |
| `dir` | `''` | 非空则按天写 `perf-YYYYMMDD.jsonl`（**跨会话历史只靠它**） |
| `warnElP99Ms` | `200` | 事件循环 p99 超过这个值（毫秒）记一条告警（同一类 30 分钟最多一条），同时进 `perf_alerts`；`0` = 关。常态 p99 在个位到几十毫秒，超过 200 ms 基本就是能感觉到的卡顿 |
| `autoLogEnabled` | **`false`** | 自动写盘默认关，**只有改成 `true` 并重启宿主才生效**（`/perf/autolog` 的运行时开关只在配置已为 `true` 时有用）。触发条件是 **CPU ≥ `autoLogCpuPct`（60% 逻辑核）或 工作集 ≥ `autoLogMemMb`（2000MB）**，两者任一满足即开一段 |
| `autoLogCpuPct` / `autoLogMemMb` | `60` / `2000` | 自动日志的触发线 |
| `autoLogHoldSec` / `autoLogDurationSec` | `5` / `20` | 持续多久算触发 / 单段最长 |
| `autoLogFileWarnMb` | `8` | 单个日志文件的体积告警阈值（MB）；只报警，不停止书写 |
| `retentionDays` | `7` | `tmp\logs-*` 保留天数，超期自动删 |

---

## 五、30 秒上手

```text
① 感觉卡        →  perf_turns            看这轮是工具慢还是模型慢
② 谁在吃资源    →  perf_procs topN:10    全机进程排名（含父 PID）
③ 某个工具超时  →  perf_slow minMs:500   具体哪次调用、哪个会话第几步
④ 改完省没省    →  perf_mark("改前") → 改 → perf_mark("改后") → perf_series
```

做完一件重活想留证据：

```text
perf_reset                      # 清场
perf_trace match:"DeepSeek" label:"改前" durationSec:20
（改代码）
perf_trace match:"DeepSeek" label:"改后" durationSec:20
perf_compare labels:["改前","改后"]
```

---

## 六、工具参考

| 工具 | 何时用 | 关键参数 | 返回 |
|---|---|---|---|
| `perf_snapshot` | 任何性能话题的**起点**，先留基线 | `topN` `slowN` `turnWindow` | 进程 CPU（两种口径）、RSS/堆、事件循环 p50/p99/max、句柄、漂移、工具榜、最近轮次分解 |
| `perf_procs` | 查「谁在吃 CPU/内存/句柄」 | `topN` `by: cpu\|mem\|handles` | 约 190 个进程 × 8 维度 + 全机合计 + **hw 硬件段** |
| `perf_turns` | 一轮莫名很慢时，判断慢在哪 | `n` | 每轮 `wallMs = toolMs + modelMs` + 最贵工具 |
| `perf_slow` | 工具超时/失败、找卡点 | `minMs` `n` | 慢调用列表（会话后 8 位 + 轮 + 步） |
| `perf_series` | 看趋势、对齐操作前后、验内存泄漏 | `metric` `windowSec` `mode: max\|avg` | 按步长聚合的点序列 |
| `perf_mark` | 开始做贵操作前打点 | `label` | 标记写入序列 |
| `perf_trace` | 盯一个进程一段时间，留证据 | `match` `durationSec` `label` `format` | CSV/JSONL + CPU(min/avg/p95/max)、工作集首尾、句柄变化 |
| `perf_compare` | 两版方案对比 | `labels` 或 `files` | 并排表格 + 相对第一份的差值 |
| `perf_reset` | 实验前清场 | — | 清统计（采样序列保留） |
| `perf_logs` | **查某个时间段谁在吃资源**（复盘卡顿/渲染/安装） | `since` `until` `pid` `name` `minCpu` `limit` | 按 pid 聚合的 cpu 均值/p95/峰值、工作集首末、样本数、覆盖文件数 + 时间窗内原始行 |
| `perf_alerts` | 确认有没有出过告警、定时巡检 | `limit` `since` `clear` | 两类告警（单个日志文件超 `autoLogFileWarnMb`、事件循环 p99 超 `warnElP99Ms`）+ 日志目录概览 |
| `perf_leaks` | 判某个进程是不是在漏内存/句柄、证明改完不漏了 | `target` `minPoints` `minSpanSec` `rssMbPerMin` `handlesPerMin` | 斜率（MB/分钟、个/分钟）、R²、预计到达上限的分钟数、判定 `leaking`/`suspicious`/`stable`/`insufficient` |
| `perf_handles` | 句柄在涨，但涨的是哪一类 | `windowSec` `minDelta` `minShare` | 按 libuv 资源类型给差值（Timeout/TCPWrap/ProcessWrap/FSReqCallback…）+ 每类的人话含义 + 最可疑的一类 |

> **HTTP 通道与工具是同一份数据的两个入口**。全部端点（`GET` 带 query，或 `POST` 带 JSON body）：
>
> | 端点 | 对应工具 / 用途 |
> |---|---|
> | `snapshot` `series` `turns` `slow` `procs` `trace` `compare` | 与同名 `perf_*` 工具等价 |
> | `marks` / `mark` | 读 / 写性能标记 |
> | `logs` / `alerts` | 与 `perf_logs` / `perf_alerts` 等价 |
> | `leaks` | 泄漏判定：斜率 + R² + 预计到达上限时间（`target=self` 或进程名/pid） |
> | `handles` | 句柄按类型对比：Timeout / TCP / ProcessWrap / FSReqCallback 等哪类在涨 |
> | `reset` / `self` / `debug` | 清统计 / 采集器自耗 / 内部状态与配置 |
> | `autolog` | 自动写盘开关与文件计数 |
> | `update` | 查 npm 新版；`?mode=preview` 预演某版本是否适配当前宿主 |
> | `diag` | 自检报告；`?format=text` 返回纯文本 |
> | `panel` | 自托管面板页（HTML，非 JSON） |
>
> `perf_logs` 的 `since`/`until` 接受 ISO 或相对量 `-30m` / `-2h` / `-90s`，不给 `since` 默认最近 1 小时。它读的是 `tmp\logs-auto` 里的**按天文件**（一天一进程一个文件），自带时间过滤与聚合，不用 agent 去 grep 成千上万个 csv。

> **端点防护**（两道闸，实现在 `lib/http-guard.js`）：全部端点只接受回环地址（`127.0.0.1` / `::1`）；有副作用的端点（`reset` `autolog` `trace` `compare` `mark` `update` `diag` `procs` —— 会写盘、拉起引擎或打外网）另需同源（`logs` 不是写操作，但它同步读盘、单次查询就能占住事件循环几百毫秒，所以也过同一道闸）。被拒的四种情况：`Sec-Fetch-Site: cross-site`（外部站点）、`Sec-Fetch-Site: same-site`（**同站跨源**，也就是回环地址上的其它端口 —— 本地开发服务器、本地工具的界面都落在这一类）、`Origin` / `Referer` 与 `Host` 不一致、`Host` 不是回环地址或端口与实际连接端口不符（挡 DNS rebinding）。curl、`diagnose.ps1`、agent 工具这类本地脚本不带这些头，照常可用。被拒次数与原因看 `/perf/diag` 的 `security` 段 —— 跨站请求读 `diag` 也会被拒，本地脚本不受影响。
>
> 这套闸的定位是**防跨站触发**，不是访问控制：本地任意进程（其它插件、脚本、扩展）仍然可以直接调用全部端点 —— 它拦的是「外部网页用一张 `<img src=http://127.0.0.1:PORT/perf/reset>` 清掉统计、打开自动写盘」这种场景。
>
> ⚠️ **反向代理 / SSH 隧道**：闸二要求 `Host` 的端口等于这条连接的实际本地端口，所以用 `ssh -L 8888:127.0.0.1:4608` 或 nginx 转发进来时，副作用端点（含面板自己的 `diag` / `procs`）会返回 403，`/perf/diag` 的 `security.recent` 会记成 `untrusted-host`。这是刻意的（否则反代就能绕过同源校验）；从隧道口访问时面板会显示「自检不可用 / 引擎不可用」，属预期行为，直接从回环地址打开即可。

---

## 七、给 agent 的触发清单

工具描述里已写入这批触发词（`【何时用】…`），模型据此决定调用。人也可以按这张表判断「该不该让它用」。

| 用户说的话 / 出现的现象 | 先调 | 期望得到 |
|---|---|---|
| 「卡」「好慢」「卡住了」「卡顿」 | `perf_turns` | 慢在工具还是模型 |
| 「内存是不是涨了」「是不是泄漏」 | `perf_series rssMb/heapUsedMb` | 增长斜率 |
| 「机器好吵」「风扇起飞」 | `perf_procs` | 谁在占 CPU |
| 「XX 工具怎么老超时」 | `perf_slow` | 具体的慢调用 |
| 「改完有没有快一点」 | `perf_mark` + `perf_series` | 前后差异 |
| 「这两个方案哪个省」 | `perf_trace` ×2 + `perf_compare` | 硬数字对比 |
| 「GPU 在干什么」「显存够吗」 | `perf_procs` 的 `hw` | 温度/功耗/利用率/显存 |
| 「这一段为什么慢」 | `perf_turns` → `perf_slow` | 定位到具体轮与步 |

**不要用它**：磁盘 IO / 网络吞吐 / 跨天历史（未落盘时）/ CPU 温度（未提权时）。

---

## 八、技术方案

### 8.1 为什么引擎用 FLINT_CHAN 写，而不是 Node / C#

| 方案 | 体积 | 运行时 | 为什么不选 |
|---|---|---|---|
| Node 子进程 | — | 自带 | 每次 spawn 要启动 V8，测出来的开销就是它自己 |
| C# 自包含单文件 | 10 MB | 无 | 能跑，但为了几百行采集捆整个 .NET |
| **FLC 原生 exe** | **31 KB** | **无** | 直接吐 x64 机器码 + 导入表，调 Win32 就是写 `api` 声明 |

引擎单轮里进程扫描 1~16 ms，整轮实测约 1.2 s（余下时间在硬件快照上），启动常驻约 28 MB。`host.js` 只做三件事：读引擎落盘的快照、订阅 DSH 事件、把数据拼成工具返回。

### 8.2 GPU 利用率：三条路，两条是坑

| 路线 | 结论 |
|---|---|
| ADL（`ADL2_OverdriveN_PerformanceStatus_Get`） | **不可信**：6 个 adapter 指向同一块卡（`\\.\DISPLAY1..6`），各报一个值且每次采样哪个有值都在变（实测 0/0/35/5/1/0），同刻 typeperf 真值 14% |
| `PdhGetFormattedCounterArrayA` | **可用**（老记录说必崩是误判）：崩因是①第一步传了 `&buf` ②第二步又传了 `&buf`（多一层间接） |
| 一条通配符 + 数组读 + 求和（**采用**） | `\GPU Engine(*engtype_3D)\Utilization Percentage`，与 typeperf / 任务管理器同口径 |

实现要点（[`apps/perfcore.fl`](https://github.com/LinLVEO/FLINT_CHAN/blob/main/apps/perfcore.fl) 的 `gpu_util_fresh()`）：

- **独立 query**，不复用引擎自己的显存 query——复用 + 条件 collect 会**阻塞挂死**（实测）
- 采样按**时间**控制（每 5 s 一次），不按轮数：`perf_trace` 会把 interval 降到 250 ms，按轮数会变成每 1.25 s 花 120 ms
- `hw.gpu_util` 是**整数百分比**，不是其它 hw 字段的 ×1000 定点

### 8.3 两个实现级的坑（改引擎前必看）

- **FLC 的指针是字节步进**（`int* +1` = 1 字节，不是 4 也不是 8）：PDH 项固定 24 B、`double` 在项内 +16 B
- 数组式 PDH：第一步必须传 `0` 只收长度；第二步传 `buf` 本身，**不能再加 `&`**

### 8.4 事件循环延迟怎么测

`perf_hooks.monitorEventLoopDelay({ resolution })` 取 p50/p99/max。它反映的是**Node 事件循环被同步代码阻塞**的程度——
比「进程 CPU%」更能解释「界面卡一下」。

---

## 九、数据口径与可信度

### 9.1 CPU 有三个分母，别混

这台机器是 **Xeon E5-2680：8 个物理核 / 16 条逻辑处理器（超线程）**。同一份 CPU 时间可以除以三个不同的东西：

| 说法 | 100% 的含义 | 上限 | 谁在用 |
|---|---|---|---|
| **逻辑核%**（本插件 `procCorePct` / 引擎 `cpu`） | **1 条逻辑处理器**跑满 | 1600%（16 条 × 100%） | perfmon `Process\% Processor Time`、Linux `top` |
| 全机%（`procHostPct` / `sysPct`） | 整机 16 条里平均占满 | 100% | Windows 任务管理器（进程页那个百分比） |
| 物理核（8 个） | —— | 单核满载其实是 200%（2 条线程各 100%） | 人手算、买 CPU 时看 |

**所以「飙到 1000 多」不是异常**：那是多线程进程把十几条逻辑处理器的占用加起来。实测 `DeepSeek Harness.exe` 主进程 **999% ≈ 10 条逻辑处理器**，在这个会话里完全正常（推理 + 工具并发）。

反过来，**单线程程序永远不会超过 100%** —— 所以 100% 确实可以读成「一条线程跑满」，但准确的说法是「一个逻辑处理器」。叫它「单核」会让人以为 1000 多 = 十来个物理核，所以底栏与面板统一用「**逻辑核%**」这个列名，并在悬停说明里写清口径。

### 9.2 字段表

| 字段 | 口径 | 常见误读 |
|---|---|---|
| `procCorePct` | **逻辑核**百分比（100% = 1 条逻辑处理器；上限 = 逻辑处理器数 × 100） | 别当全机占比，也别当物理核数 |
| `procHostPct` | `procCorePct / 逻辑处理器数`，**全机**占比（0~100） | 与前一个是同一份数据的两个分母 |
| `sysPct` | **整机**所有进程加起来（0~100） | 它不是「本进程折算」，是整台机器 |
| `cores` | 逻辑处理器数（`GetActiveProcessorCount` / `os.cpus().length`）= 16 | 不是物理核数（那是 8） |
| `cpuMilli` | 0.001% 单位，避免 0.4% 被截断成 0 | |
| `modelMs` | 差值（含排队、网络重试） | 不能当「模型推理耗时」 |
| `hw.gpu_util` | 整数百分比，**PDH 口径** | LHM 同刻报过 58%（PDH 13%），已以 PDH 为准，LHM 原值留档 `gpu_load_lhm` |
| `hw.mask` | 每一位标明该字段是否有值 | 为 0 的字段不是「0%」，是「拿不到」 |

### 9.3 前端怎么显示（底栏一行 + 自托管面板）

界面只有两处：DSH 窗口底栏的一行状态条（`shell.bottom`），以及它右侧 `panel` 链接打开的 `/perf/panel`。

**底栏一行**（每 3 s 拉一次 `GET /perf/snapshot`）：

| 片段 | 含义 | 何时变色 |
|---|---|---|
| `dsh-perf` | 插件名 | — |
| `ds 134.3%` | DSH 全部进程合计，逻辑核口径 | ≥ 400% 变红 |
| `main-thread 52.9%` | 本进程主线程 CPU（`procCorePct`），比 `ds` 小是正常的 | — |
| `mem 1.8G` | DSH 全部进程工作集合计 | — |
| `el p99 36.9ms` | 本进程事件循环 p99 | ≥ 200 ms 变红 |
| `tools 128/1` | 本会话工具调用数 / 失败数 | 有失败变红 |
| `machine 26.8%` | 全机 CPU（16 条逻辑核合计），与任务管理器同口径 | ≥ 80% 变红 |
| `pwr 139W` | 整机功耗；未提权时显示 `pwr 139W?`（不含 CPU） | 不含 CPU 时变黄 |
| `check update` | 手动查新版（见 §12.2） | 有新版红框 |
| `panel` | 打开 `/perf/panel` | — |

**面板 `/perf/panel`**（HTML 由插件自己吐，宿主 60 s 缓存）：

| 区块 | 内容 |
|---|---|
| KPI 卡（10 张） | 进程 CPU（逻辑核）/ 进程 CPU（全机）/ 全机 CPU / RSS / 堆 / 事件循环 p99 / 定时器漂移 / 句柄 / 工具调用与失败 / 轮次 |
| 趋势图 | 事件循环 p99、CPU、内存、句柄等时间序列 |
| 进程 | 全量进程表（按 name / PID 过滤，`逻辑核%` 与 `全机%` 两列） |
| 轮次开销 | 每轮 `wallMs = 工具 + 模型/等待` |
| 工具耗时 | 每工具 p50 / p90 / p99 / max / 失败数 |
| 慢事件 | 超过 `slowToolMs` 的调用 |
| 告警 | 最近告警（内存环） |
| 自检 / 降级状态 | `/perf/diag` 的文本版 |

实测交叉验证（同一时刻，两个独立 API）：

```
Σ 各进程 cpu / 16 核 = 24.2%    vs    sys.cpu = 28%     差 3.7 个百分点
GPU 利用率（PDH 求和）  = 13~16%  vs    typeperf 3D = 14.7~17.1%
GPU 显存（PDH）        = 622~638MB vs  HwBridge 报 539MB 口径不同（一个是占用、一个是驱动视角）
```

---

## 十、资源占用与真实体积账

### 10.1 运行开销（实测，16 核 / 16 GB / RX 560）

| 项 | 值 |
|---|---|
| `perfcore.exe` | 31 KB 二进制；启动常驻约 **28 MB**，之后随时间增长（见 §十一 第 8 条） |
| 单轮节奏 | 实测约 **1.2 s/轮**（进程扫描 1~16 ms，其余时间在硬件快照上） |
| 自耗（`engineIntervalMs=500`） | 约 **1.2% 逻辑核** |
| 插件自身（Host 半） | 每 tick p50 1 ms / p99 1 ms |

### 10.2 体积账（别被「31 KB」误导）

**31 KB 只是采集引擎，不是整个插件。** 完整安装后是 **6.2 MB**：

| 组成 | 体积 | 谁写的 | 能压掉吗 |
|---|---|---|---|
| `engine\perfcore.exe` | **31 KB** | FLINT_CHAN | 已到底（纯机器码 + 导入表） |
| `host.js` + `client.js` + `lib\*.js` + `locale` | ~170 KB | JavaScript | 可再压 |
| **`engine\HwBridge.dll`** | **5.9 MB** | **C# + LibreHardwareMonitor（第三方库）** | **不能**——除非自己写 Ring0 MSR、ADL、传感器枚举与型号表 |
| 合计（npm 包，gzip） | **2.9 MB** | | |

所以准确的表述是：

- ✅ **零运行时依赖**：目标机不需要装 .NET / Node / Python，解压即跑
- ✅ **采集引擎极小**：31 KB 干约 190 个进程 × 8 维度 + 系统级数据
- ❌ **整个插件并不小**：99% 的体积来自那个第三方硬件桥，而它提供的是 CPU 温度/功耗/频率这类必须有厂商驱动或内核访问的数据

如果想看到"真正的 31 KB 级插件"，就得砍掉硬件层——那正好说明**体积取决于所封装的库，而不取决于语言**。

---

## 十一、已知限制

1. **CPU 温度 / 频率 / 功耗需要提权**（Ring0 MSR）。未提权时 `hw.cpu_temp / cpu_clock / cpu_pwr` 读到 0，
   且此时 **`hw.sys_pwr` 不含 CPU 部分**——LHM 的 Total Power 只累加它读得到的部件。
   已实测：4 个进程把 CPU 拉满 100%，`sys_pwr` 在 61~62 W 之间不变，差值 0 W。
   其它机型 / 其它 LHM 版本下是否有例外未逐一验证，判断依据看 `hw.power.complete` 与 `hw.mask`，别只看数字。

   **启用方式：以管理员身份启动 DSH。** 引擎会继承宿主的令牌，`cpu_pwr` 随即有值
   （参考值：管理员运行下 `cpu_temp 56°C / cpu_pwr 76W / gpu_pwr 17W / sys_pwr 138W`）。

   Ring0 权限属于**启动引擎的宿主进程**，不在采样器上：历史版本里另有一个带 `requireAdministrator`
   的 `perfcore-admin.exe`，切换它并不能提升权限，因此已不再打包，也没有「切换引擎」入口。
   以管理员启动宿主是唯一途径。

   API 侧读取 `hw.power.complete`：`false` 表示 `sys_pwr` 偏小，不可当作整机总功耗。

   > **运行时产物**：以管理员运行时，LHM 会在 `engine\` 下释放 WinRing0 驱动（`perfcore.sys`，14 KB）
   > 用于读取 MSR。该文件不在 npm 包内，也不纳入版本控制（`.gitignore` 已排除 `*.sys`）。
   > 部分安全软件会将 WinRing0 标记为 HackTool（驱动自身的历史问题，CVE-2020-14979）。
   > 不需要 CPU 温度/功耗时以普通权限运行即可；未提权时不加载该驱动，文件是否残留取决于此前是否有管理员会话跑过，可手工删除。
2. **跨会话历史要开 `dir`**：默认只在内存里留 `retainSec`（900 s）的环形缓冲，进程结束即丢。
3. **磁盘 IO / 网络吞吐不采**：需要驱动或子进程，会把测量污染。
4. **GPU 利用率约 5 s 刷新一次**：按时间控频的副作用（这是刻意的，避免自耗随采样频率放大）。
5. **仅 Windows x64**：引擎直接用 Win32 API 与 PE 导入表。
6. **引擎重启后首轮** `engine.wallMs` 会写成时间戳绝对值（第二轮起正常），已知小瑕疵。
7. **采样精度到不了配置值**：`engineIntervalMs` 默认 500，但整轮实测约 1.2 s（时间几乎都花在硬件快照上，
   进程扫描只占 1~16 ms），所以低于 1.2 s 的瞬时尖峰采不到，调小配置也不会按比例变密。
8. **引擎常驻内存随时间增长**（已知问题，本版起有自动回收）：启动约 28 MB，跑几小时后会涨到数百 MB
   （实测 4.7 小时 27.7 MB → 375.7 MB，句柄 253 → 28,848）。根因在 `HwBridge.dll`（LibreHardwareMonitor
   的 Update 内部）与 PresentMon 通道，属第三方行为。`0.2.3` 起加了**引擎资源回收**：引擎自身 RSS
   ≥ 600 MB 或句柄 ≥ 8000 时，watchdog 会把它杀掉重拉，占用回到起点（回收瞬间有 1~3 秒空窗，
   `/perf/diag` 的 `engineWatchdog.recycleCount` 记录次数、`stale` 会短暂为 true）。
   `perf_series` 的 `metric: rssMb` 仍可看宿主侧曲线。
9. **WinRing0 内核服务在退出时自动清理**（`0.2.3` 起）：以管理员身份运行时 LHM 会释放
   `perfcore.sys` 并注册内核服务 `R0perfcore`；进程退出不再自动卸载，注册表里会留一个僵尸服务项。
   现在插件在卸载 / 宿主退出时执行 `sc stop` + `sc delete`，结果记在 `/perf/diag` 的 `ring0Cleanup`。
   只在本次会话确实启动过引擎时才清（不会去动别人的同名服务）。**删服务需要管理员权限**：非管理员启动的宿主上这一步会静默失败（`/perf/diag` 的 `ring0Cleanup.result.failed` 里能看到 `access denied`），此时按下面的命令手动删即可。手动兜底：

   ```powershell
   sc.exe query R0perfcore
   sc.exe delete R0perfcore
   ```

   历史版本还留下过一个指向已删除目录的 `R0perfcore-admin`，同样会被自动清理；手动删也行，不影响运行。
---

## 十二、更新与升级

**能自动做的只有一件事：报告是否存在新版。** 装上去这件事在 DSH 里归 `plugin_manager` / `dsh plugin`（转发 pnpm）管，装完要重启 `dsh web`；插件自己不会 spawn 包管理器、不会改自己的目录、不会重启宿主。

### 12.1 检查通道 = 一个 npm registry GET

```
GET https://registry.npmjs.org/@linlveo%2Fdsh-perf
    .dist-tags.latest            最新版本号
    .time[version]               发布时间
    .versions[v].dist.unpackedSize / tarball / fileCount
```

无需 token；registry 对任意来源回 `Access-Control-Allow-Origin: *`（返回 `Access-Control-Allow-Origin: *`），所以**浏览器也能直接打**。

只有一条路：**Host 端点** `GET|POST /perf/update`（`checkUpdate()` / `checkUpdate.mjs` 用同一份实现）。
30 分钟缓存写 `tmp/update-check.json`，带 `force=true` 绕过缓存；`mode=preview` 预演某个版本是否适配当前宿主。
唯一失败后果：按钮显示 `check failed`，其余功能照常。

想不开界面就验证：

```powershell
node scripts\check-update.mjs            # 走缓存
node scripts\check-update.mjs --force    # 强制打 registry，看到完整 JSON
```

### 12.2 前端怎么提示

底栏只有**一个** `check update` 按钮，**点了才查**（加载时不打 registry、不做后台轮询）：

| 状态 | 按钮显示 | 悬停提示 |
|---|---|---|
| 还没查过 | `check update` | 点一下才查，向 npm registry 查一次最新版本 |
| 查询中 | `checking...`（虚框，不可点） | — |
| 已是最新 | `up to date` | 当前版本与最新版本 |
| 有新版本 | `v<最新> available`（红框） | 升级命令 `dsh plugin add @linlveo/dsh-perf@<最新>` |
| 查不到 | `check failed` | 失败原因（离线 / registry 不通）；插件本体不受影响 |

请求走同源 `GET /perf/update?force=true`，`force=true` 绕过宿主侧 30 分钟缓存——手动点就该是真查。

版本号取自 `host.js` 读的 `package.json`；前端 `CLIENT_VERSION` 是前端自报的兜底值，**两处必须一致**，`selftest.mjs` 有断言卡这一点。

### 12.3 手动升级（三条路，优先级从高到低）

```powershell
# ① 官方 CLI（转发 pnpm）—— 推荐
dsh plugin add @linlveo/dsh-perf@latest
# 然后重启 dsh web

# ② DSH 插件页「Add plugin」填 @linlveo/dsh-perf@latest
#    （0.2.x 的 install_bundle 链路缺 pnpm.mjs，会 MODULE_NOT_FOUND，走 ① 更稳）

# ③ 手动：改 junction 目标 / 解 npm 包覆盖
dsh plugin add @linlveo/dsh-perf@0.1.3 --profile desktop   # 指定 profile
```

降级同理：`dsh plugin add @linlveo/dsh-perf@0.1.1`。

### 12.4 为什么不用现成的更新库

`@stardustlc/dsh-updates` 那类库把包名白名单写死在 `policy.js` 里 —— `metadata()` 第一行就是 `if (!Object.hasOwn(PACKAGES, name)) throw 'unknown-package'`，只服务自家插件族，第三方包名进不去。而 npm 这条通道本身就是一个 GET，自己写 80 行比接一个带白名单的依赖更省事。

---

## 十三、回退

| 想退什么 | 怎么做 |
|---|---|
| 整个插件 | profile 的 `cordis.patch.yml` 注掉 `perf-probe` 行 + 删 `node_modules\dsh-perf` 链接 |
| 原生引擎 | 结束 `perfcore` 进程即可（插件会按需重启）；永久停用就注掉插件 |
| 自动日志 | 默认已关（配置 `autoLogEnabled: false`）；要开就把它改成 `true` 再重启宿主。运行时暂停/恢复走 `/perf/autolog?enabled=false\|true`，但配置为 `false` 时这个开关不生效 |
| 采样落盘 | `dir: ''` |
| 编译回滚 | 二进制有 `engine\perfcore.exe.bak-*`；源码以 [`FLINT_CHAN/apps/perfcore.fl`](https://github.com/LinLVEO/FLINT_CHAN/blob/main/apps/perfcore.fl) 为准 |
| 卸载后的驱动服务 | `0.2.3` 起退出时自动 `sc stop` + `sc delete`；手动兜底仍是 `sc.exe query R0perfcore` → `sc.exe delete R0perfcore`（见 §十一 第 9 条） |

---

## 十四、目录结构

```
dsh-perf/
  host.js                   Host 半：采集聚合 + /perf/* 端点 + 13 个工具 + 自动日志 + 自检
  client.js                 前端：只挂 shell.bottom 一行状态条（约 11 KB，全 ASCII，避免编码问题）
  ui/panel.html             自托管面板（完整数据，不经过宿主前端模块系统）
  diagnose.ps1              安装前环境诊断（只读，七项检查，退出码 0/1/2）
  lib/
    collector.js            进程内指标（事件循环 / CPU / 内存 / 句柄）
    aggregate.js            工具与轮次归因（含进行中轮次）
    trace-rows.js           trace 解析 / 统计纯函数（可离线测）
    logstore.js             日志存储与时间窗检索
    diagnose.js             诊断文本组装与落盘（人看的那份）
    http-guard.js           /perf/* 两道闸：loopback 限定 + 副作用端点同源校验
    engine-health.js        引擎健康状态机 + 自动日志结算判定（可离线测）
    winring0.js             WinRing0 内核服务清理（退出时 sc stop + sc delete）
    leakdetect.js           泄漏判定：最小二乘斜率 + R² + 预计到达上限的分钟数
  engine/
    perfcore.exe            采集引擎（FLINT_CHAN 写的，31 KB，零运行时）
    HwBridge.dll            硬件桥（LHM 编成的原生 DLL，必须与 exe 同目录）
  scripts/selftest.mjs      离线自检（175 条断言，退出码 0/1；引擎在跑时另有 7 条活体断言）
  scripts/check-update.mjs  手动跑一次更新检查（复用 host.js 的同一份 checkUpdate）
  scripts/live-test.mjs     对着运行中的宿主逐项打端点
  scripts/guard-live.mjs    端点防护的真链路验证（桩 ctx 起端口，打跨站/同源两类请求）
  scripts/demo-load.mjs     负载生成器（live-test 内部也用）
  locale/{zh,en}.json
  cordis.patch.yml          配置补丁（bundle 入口）
  docs/DETAIL.md            实现细节（英文）
  docs/DESIGN-v2.md         设计基线与分阶段计划（中文）
  tmp/                      运行时：快照 / 开关文件 / 日志 / 诊断报告（不入库）
```

> `engine\` 下以 `*.bak-*` 结尾的是引擎历史版本，不入库；以管理员运行时 LHM 还会在这里释放
> `perfcore.sys`（WinRing0 驱动），同样是运行时产物。历史版本留下的 `perfcore-admin.exe` 已不再打包，
> 目录里若还有旧副本可以直接删。

---

## 十五、开发

```powershell
# 引擎（FLINT_CHAN 语言；源码在 FLINT_CHAN 仓库）
# https://github.com/LinLVEO/FLINT_CHAN/blob/main/apps/perfcore.fl
cd <FLINT_CHAN 仓库>\apps
hlc.exe perfcore.fl                 # → perfcore.exe（纯自产机器码 PE）
copy perfcore.exe <插件目录>\engine\

# 前端/Host 改动
# · client.js / ui\panel.html → 刷新页面即可
# · host.js        → 必须重启 dsh web（Host 模块已加载进内存，热重载不重新 import）

# 自检（离线，测纯函数 + 快照契约，不碰网络）
node scripts\selftest.mjs           # 175 passed（看 fixed 那一行）才算过；退出码 1 = 有失败

# 联调（在线，逐项打端点，顺带跑一次忙等 vs 睡眠的对照）
node scripts\live-test.mjs          # 打印 result: N passed / M warnings；退出码 1 = 有失败
$env:PERF_BASE="http://127.0.0.1:3080"; node scripts\live-test.mjs   # 换端口

# 负载生成器（live-test 内部也用，也能手工配 perf_trace）
node scripts\demo-load.mjs cpu  4000    # 单线程忙等 → 逻辑核 ≈ 100%
node scripts\demo-load.mjs cpu4 4000    # 4 条 worker → 逻辑核 ≈ 300~400%
node scripts\demo-load.mjs sleep 4000   # 只挂定时器 → ≈ 0%
node scripts\demo-load.mjs alloc 4000   # 持续分配 → 看 RSS
```

两个自检的分工，别混：**`selftest` 不需要宿主在跑**（改完代码先跑它），`live-test` 需要宿主在跑（验证端点与采集链路真的通）。

---

MIT License © `_Lin_chan`







