# dsh-perf — DeepSeek Harness 性能侦测台

> 把「DSH 卡不卡、卡在哪、是不是在漏」变成可查的数字。
> `v0.2.5` ｜ Windows x64 ｜ DSH `0.2.x` ｜ 13 个 `perf_*` 工具 ｜ 引擎是 32 KB 原生程序，零运行时依赖。

## 能干什么

按你会问的问题组织，不是按功能列表。

| 你会问 | 调什么 | 拿到什么 |
|---|---|---|
| 这轮怎么这么慢 | `perf_turns` | 墙钟 = 工具耗时 + 模型/等待，一眼看出是谁拖的 |
| 现在谁在吃 CPU / 内存 | `perf_procs` | 全机进程表：CPU、工作集、私有字节、句柄、线程、父 PID |
| 是不是在漏 | `perf_leaks` | 斜率（MB/分钟、个/分钟）+ R² + 预计到上限时间；四档 `leaking` / `suspicious` / `stable` / `insufficient`。判进程要先调过 `perf_procs` 攒样本（10 秒一条、留 30 分钟） |
| 漏的是哪类句柄 | `perf_handles` | 每类的 `之前 → 现在（Δ）` + 人话含义 + 最可疑的一类（单类涨 ≥5 且占总增量 ≥30% 才判可疑） |
| 某个工具为什么老超时 | `perf_slow` | 分位耗时 p50/p90/p99 与失败数 |
| 改完到底快没快 | `perf_trace` + `perf_compare` | 两份采样并排，给差值 |
| 昨晚那次尖峰是谁 | `perf_logs` | 按时间窗查自动日志（超阈值才写盘） |
| 这插件自己吃多少 | `perf_series`（`selfMs`）| 自耗 p50/p99，证明不干扰被测对象 |
| 出过告警没 | `perf_alerts` | 历史告警 + 日志目录概览 |
| 给某次操作打个点 | `perf_mark` | 时间戳标记，事后与曲线对齐 |
| 插件的状态对不对 | `/perf/diag` | 版本门、依赖字节数、降级清单、句柄分类 |

**一句话能力**：它能把「卡」拆成三层——进程内（事件循环延迟、工具与轮次归因）、进程级（谁在吃）、
硬件级（温度/功耗/GPU），并且**只报数字不猜原因**。

## 不能干什么（先说清楚，免得白装）

1. **只支持 Windows x64**。引擎是原生 PE，没有 Linux/macOS 版本。
2. **只支持 DSH 0.2.x**。版本门在 `package.json` 的 `engines.dsh`，超出范围会明确告知但不阻止运行。
3. **受保护进程读不到**：System、PPL 反作弊等 `OpenProcess` 失败，它们在表里显示 0，不是真的不占资源。
4. **不给调用栈，不给 native 分配明细**。要这些得上 ETW / WPA / 调试器，本插件只回答"哪个进程、涨多快"。
5. **句柄类型分两层**：本进程给 Node/libuv 活动资源（`Timeout`/`TCPWrap`…）；
   别的进程的**内核对象**（`Mutant`/`File`/`Event`）要用 `scripts\handle-probe.ps1` 枚举。
   「Node 侧没涨但句柄总数在涨」本身就是结论：泄漏在原生层。
6. **CPU 温度 / 频率 / 功耗需要管理员启动宿主**。不提权时这三项为 0，`sys_pwr` 也不含 CPU。
7. **采样精度到不了配置值**：`engineIntervalMs` 默认 500，但整轮实测约 1.2 秒，
   低于 1.2 秒的瞬时尖峰采不到，调小配置不会按比例变密。
8. **端点防护只防浏览器跨站**（CSRF 硬化），不是鉴权：本地任意进程仍可直接调全部端点。
9. **引擎自身 RSS 仍随时间增长**（句柄那条已在 `0.2.4` 修掉），有 `recycle` 兜底。
10. **没有服务端**：不跨机器、不上报、不做多人汇总。

## 安装

装之前先跑环境诊断（`diagnose.ps1`，只读，不改任何东西）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File diagnose.ps1
```

它会检查宿主版本、profile 挂载、面板与引擎文件是否齐。

**装了之后必须重启 `dsh web`**——Host 模块已被加载进内存，不重启不生效。

```powershell
# ① 官方 CLI（转发 pnpm）—— 推荐
dsh plugin add @linlveo/dsh-perf
# ② 桌面端「插件」页 → Add plugin → 填 @linlveo/dsh-perf@latest
# ③ 开发/自用：把插件目录链进 profile。路径必须是 node_modules\<scope>\<name>，
#    即 node_modules\@linlveo\dsh-perf（@linlveo 这一级目录也要先建好）。
#    再在 profile 的 cordis.patch.yml 里 insert 一段：id: perf-probe / name: '@linlveo/dsh-perf'
```

> 三处 `name` 必须一致：`package.json` 的 `name`、插件自带 `cordis.patch.yml` 的 `name`、
> profile patch 行的 `name`。不一致时后端能起、前端静默不出现。

## 工具清单（13 个）

| 工具 | 用途 |
|---|---|
| `perf_snapshot` | 当前全貌：进程 CPU、RSS/堆、事件循环 p50/p99、句柄、工具榜、最近轮次 |
| `perf_series` | 某指标的时间序列（`procCorePct` `rssMb` `elP99` `handles` `selfMs` …） |
| `perf_turns` | 轮次开销分解（含进行中的轮次） |
| `perf_slow` | 超过阈值的工具调用，按耗时排 |
| `perf_procs` | 进程级快照（来自引擎，全机） |
| `perf_trace` | 对某个进程按间隔采样，写 CSV |
| `perf_compare` | 两份 trace 并排对比 |
| `perf_leaks` | 泄漏判定：斜率 + R² + ETA |
| `perf_handles` | 句柄按类型对比与判读 |
| `perf_logs` | 按时间窗查自动日志 |
| `perf_alerts` | 告警查询与清理 |
| `perf_mark` | 打时间戳标记 |
| `perf_reset` | 清零统计（采样序列保留） |

## HTTP 端点

脚本与 curl 用同一份数据，`GET` 带 query 或 `POST` 带 JSON body 等价。

**端口从哪来**：宿主端口每次启动都会变（桌面端随机分配）。它就是你浏览器地址栏里 `dsh web` 的端口，
也可以看宿主启动输出，或 `netstat -ano | findstr LISTENING` 里 `DeepSeek Harness.exe` 占的那个。
`diagnose.ps1 -Port <端口>` 也能直接验一条端点。

只读：`snapshot` `series` `turns` `slow` `marks` `logs` `alerts` `self` `debug` `leaks` `handles` `panel`。
有副作用的端点（`reset` `autolog` `trace` `compare` `mark` `update` `diag` `procs` —— 会写盘、拉起进程或打外网，因此要求同源）。`logs` 不是写操作，但它同步读盘、单次就能占住事件循环几百毫秒，也过同一道闸。

```powershell
Invoke-RestMethod "http://127.0.0.1:<端口>/perf/diag"
Invoke-RestMethod "http://127.0.0.1:<端口>/perf/leaks?target=perfcore.exe"
```

防护两条闸：只接受回环地址；副作用端点要求同源（`cross-site` 与 `same-site` 直接 403，
`Host` 必须是回环名且端口等于实际连接端口）。被拒原因看 `/perf/diag` 的 `security` 段。

## 配置项（`cordis.patch.yml` 的 `config`）

采样相关：

| 键 | 默认 | 说明 |
|---|---|---|
| `tickMs` | `1000` | 进程内采样间隔 |
| `engineIntervalMs` | `500` | 引擎采样间隔（实际一轮约 1.2 s） |
| `retainSec` | `900` | 进程内序列保留点数（= 秒） |
| `maxSamples` | `1000` | 每个工具保留的耗时样本数（分位用它算） |
| `slowToolMs` | `800` | 工具耗时超过此值算「慢」 |
| `turnWindow` | `20` | 快照里带多少条最近轮次 |
| `warnElP99Ms` | `200` | 事件循环 p99 超此值记告警，`0` = 关 |
| `dir` | `''` | 额外落盘目录（JSONL），空 = 不落 |

自动日志（**默认关闭**，`autoLogEnabled: true` 且重启宿主才生效）：

| 键 | 默认 | 说明 |
|---|---|---|
| `autoLogEnabled` | `false` | 总开关 |
| `autoLogCpuPct` | `60` | 某进程 CPU ≥ 此值（逻辑核）开始记一段 |
| `autoLogMemMb` | `2000` | 工作集 ≥ 此值（MB）也算超阈值 |
| `autoLogHoldSec` | `20` | 连续低于阈值多久收尾 |
| `autoLogDurationSec` | `300` | 单段最长时长 |
| `autoLogFileWarnMb` | `64` | 单个日志文件超此体积记告警 |
| `retentionDays` | `7` | 超期日志自动清理 |

运行时暂停/恢复：`/perf/autolog?enabled=false`（但配置为 `false` 时这个开关不生效）。

## 口径（最容易出错的三条）

- `procCorePct` 是**逻辑核口径**（100% = 吃满一个核）；`procHostPct` 是按核数折算的全机占比；
  `sysPct` 是整机。三者分母不同，别混。
- `now.procCorePct` 只是当前进程的**主线程**；`family.cpuCorePct` 才是全部 Harness 进程合计，
  实测两者能差 50~70 倍。
- `handles` 是句柄总数，`handlesByType` 才是分类。判断泄漏看趋势不看单点，
  用 `perf_leaks` 而不是自己拿两个数字相减。

## 已知问题

1. **引擎 RSS 随时间增长**（句柄泄漏已在 `0.2.4` 修复：原因是 `gpu_init()` 每轮新建 PDH 查询却不关闭）。
   RSS 这条尚未定位到具体分配点。`0.2.3` 起有回收兜底：RSS ≥ 600 MB 或句柄 ≥ 8000 时杀掉重拉。
2. **采样精度约 1.2 秒一轮**（见上文局限 7）。
3. **WinRing0 驱动**：提权运行时 LHM 会释放 `perfcore.sys`，部分安全软件会标 HackTool（驱动自身的历史问题）。
   插件在卸载/退出时执行 `sc stop` + `sc delete` 清理服务项；删服务需要管理员权限，非管理员会静默失败并记进 `ring0Cleanup`。
4. **反代 / SSH 隧道**：`Host` 端口与实际连接端口不一致，副作用端点会 403，属预期行为。

## 回退与卸载

| 想退什么 | 怎么做 |
|---|---|
| 停用插件 | 注掉 profile `cordis.patch.yml` 里 `perf-probe` 那一段，重启宿主（**不要**用插件管理页 disable，会重写 patch 丢失手工段） |
| 卸载 | `dsh plugin remove @linlveo/dsh-perf`，再删 profile 里的 insert 段 |
| 清理驱动服务 | 退出时应自动清理；手动兜底 `sc.exe query R0perfcore` → `sc.exe delete R0perfcore` |
| 引擎回滚 | `engine\perfcore.exe.bak-*` 是历史版本，覆盖回去即可 |

## 目录结构

```
host.js                   Host 半：采集聚合 + /perf/* 端点 + 13 个工具 + 自检
client.js                 底栏状态条（dsh.client，可选）
ui/panel.html             自托管面板 /perf/panel
lib/collector.js          进程内指标（事件循环 / CPU / 内存 / 句柄）
lib/aggregate.js          工具与轮次归因
lib/logstore.js           日志存储与时间窗检索
lib/leakdetect.js         泄漏判定（斜率 + R²）
lib/handles.js            句柄按类型对比与判读
lib/trace-rows.js         trace 解析与统计
lib/http-guard.js         端点两道闸
lib/engine-health.js      引擎健康状态机 + 结算判定
lib/winring0.js           WinRing0 服务清理
engine\perfcore.exe       采集引擎（FLINT_CHAN 写的原生程序）
engine\HwBridge.dll       硬件桥（LHM 编成的原生 DLL，必须与 exe 同目录）
scripts\selftest.mjs      离线自检（175 条断言；引擎在跑时另有 7 条活体，总 182）
scripts\guard-live.mjs    端点防护真链路验证
scripts\handle-probe.ps1  句柄按对象类型枚举
scripts\live-test.mjs     对着运行中的宿主逐项打端点
scripts\demo-load.mjs     负载生成器
scripts\check-update.mjs  手动跑一次更新检查
diagnose.ps1              装前环境预检
```

引擎源码：[`FLINT_CHAN/apps/perfcore.fl`](https://github.com/LinLVEO/FLINT_CHAN/blob/main/apps/perfcore.fl)。
设计决策见 `docs/DESIGN-v2.md`，实现细节见 `docs/DETAIL.md`，时间线见 `PROGRESS.md`。
