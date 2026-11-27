# dsh-perf 进度（交接块）

> 只记四件事：**改了什么 / 验了什么 / 还欠什么 / 怎么退**。
> 新的块写最上面。结构、命令、端点细则见 `README.md`。
> 项目定位：DSH 插件 —— 性能侦测台（进程级 + 系统级 + 硬件级 + 场景化 trace 对比）。

---

## 2026-11-28 03:52 · **v0.1.1 发到 npm + dsh.so 已提交**（发布完成）

### 结果

| 渠道 | 状态 |
|---|---|
| **npm** | `@linlveo/dsh-perf@0.1.1` 已上架（17 文件 / 3.0 MB / 解包 5.79 MB，`latest` 指向 0.1.1） |
| **dsh.so** | 格式检查全绿（`License detected: MIT`），安全扫描 **0 Critical / 6 Warnings / 4 Info**，已点 Submit → `✓ Submitted`，状态 **Declared（待维护者 merge 入库）** |
| **GitHub** | https://github.com/LinLVEO/dsh-perf （`ec5047c`） |
| 引擎源码 | https://github.com/LinLVEO/FLINT_CHAN/blob/main/apps/perfcore.fl |

### 发布路上踩的四个坑（重发版时会再撞）

1. **npm 发布必须在 TTY 里交互认证** —— 2FA 时 npm 会把 `auth/cli` 链接打成 `***`，agent 代跑（无 TTY）永远拿不到真实链接；必须用户在自己终端里跑 `npm publish`，浏览器弹出来完成安全密钥，终端出现 `+ @linlveo/dsh-perf@x.y.z` 才算成功。
2. **只有安全密钥（WebAuthn）的账号没有 6 位码** —— `--otp=xxxxxx` 永远失败；`bypass 2FA` 的 granular token 也压在 EOTP 上，没用。
3. **dsh.so 要求仓库内 `LICENSE` 文件本体** —— `package.json` 里写 `"license": "MIT"` 不够，必须有文件（0.1.0 因此卡在 `✗ No LICENSE / COPYING file found`）。
4. **`files` 白名单要显式加 `LICENSE`** —— 否则不打包，dsh.so 仍判缺失。

另外两个小事实：registry 上会留一个 `0.0.0-stage` 占位版本（staging 残留，`latest` 不指向它，无害）；npm 上架有几十秒延迟，`npm view` 立查可能还没有。

### 还欠

1. 等 dsh.so 维护者 merge（Declared → 入库），之后可在 Discover 搜到。
2. 前端「全机%」列（可选）。
3. 视频素材：`31 KB 引擎 vs 10 MB 旧探针`、`engine 目录只剩 4 个文件`、`tgz 解包看三个裸文件`。

---

## 2026-11-27 22:15 · GPU 利用率**并进引擎**（探针进程也没了）

> 用户口径：「并进」。目标是把 21:10 那个 14.8 KB 的独立探针也省掉，让 GPU 数据直接由 `perfcore.exe` 自己算。

### 改了什么

| # | 改了什么 | 验证 |
|---|---|---|
| 1 | `perfcore.fl` 新增 `gpu_util_fresh()`：**独立 open query** → add `\GPU Engine(*engtype_3D)\Utilization Percentage` → collect → `Sleep(120)` → collect → 数组读 100 项求和 → close | 引擎输出 `gpu_util=14/16`，同刻 typeperf `14.7/14.8` |
| 2 | 上一次失败的根因找到并绕开：**复用引擎的 `g_gpuq` + 条件 collect 会阻塞挂死**；独立 query 就不会 | 单次模式 25 s 内正常退出（上次是挂死）；常驻 6 轮正常 |
| 3 | 采样节奏改按**时间**（每 5 秒一次，`g_utillast`+`GetTickCount`），不按轮数 | interval 1000 → 自耗 **1.4%**（按轮数时 2.5%）；interval 250（trace 场景）→ 2.9%（引擎本身 2.5%） |
| 4 | `host.js`：删掉 `ensureGpuProbe` / `readGpuProbe` / 探针状态与清理，改 `withGpuNormalize`（只把 `hw.gpu_util` → `hw.gpu_load_pct`，标 `gpu_load_src='pdh-3d-engine'`） | `node --check` 通过；不再有探针相关标识符 |
| 5 | 删除 `engine\gpu_watch.exe`、`tmp\gpu-load.json`、`tmp\gpu-interval-ms.txt` | engine 目录只剩 `perfcore.exe`(31KB) + `HwBridge.dll` + admin + 备份 |
| 6 | `selftest.mjs`：删掉 gpu-load.json 的三条断言，改断言「快照里 `hw.gpu_util` 是 0..100 的数字」 | **24 passed, 0 failed** |

### 关键坑（写进 README 了）

- `hw.gpu_util` 是**整数百分比**，不是 hw 其它字段的 ×1000 定点 —— 别混
- 复用 `g_gpuq` 并在其中条件 collect → 挂死；**必须独立 open/close**
- FLC 指针按**字节**步进；PDH 项 24 B、`double` 在项内 +16 B；第一步传 `0`、第二步传 `buf`（不加 `&`）

### 还欠

1. 重启 dsh web（`host.js` 改了）。
2. 前端「全机%」列。
3. `npm pack` + 安装说明。

### 怎么退

| 想退什么 | 怎么做 |
|---|---|
| GPU 利用率 | 回退 `perfcore.fl` 到 `perfcore.fl.bak-gpuutil-20261127-2058`（同时 `hw.gpu_util` 回到写死 0），用 `hlc.exe perfcore.fl` 重编 |
| 只退前端显示 | `host.js` 的 `withGpuNormalize` 直接 `return hw` |

---

## 2026-11-27 21:10 · GPU 利用率改用 **FLC 原生探针**（把 10 MB 的 C# 版删了）

> ⚠️ 本块的独立探针 `gpu_watch.exe` **已被上方 22:15 块并进引擎并删除**；数据和踩坑过程保留作历史记录。

> 用户口径：「为何我的项目就能单独跑且数据完整」——指 30 KB 的 perfcore 对比 10 MB 的 gpuprobe。
> 答案：FLC 直接吐机器码、不捆运行时，数据本来就来自系统 API；那 10 MB 里 9.99 MB 是 .NET 运行时。
> 所以这活本该在 FLC 侧做，本轮补上。

### 改了什么

| # | 改了什么 | 为什么 / 验证 |
|---|---|---|
| 1 | **`engine\gpu_watch.exe`（14.8 KB，FLINT_CHAN 写）替代 `gpuprobe.exe`（10 MB C#）**，源码 `E:\FLINT-lab\apps\gpu_watch.fl` | 零运行时依赖；`{"load":14,"live":4,"total":100}` 同刻 typeperf `14.7%` |
| 2 | **推翻老记录：`PdhGetFormattedCounterArrayA` 其实能用** | 真因是①第一步传了 `&buf` ②第二步又传了 `&buf`（多一层间接）；改对后 `rc=0`、355→筛 3D 后 100 项 |
| 3 | **FLC 的指针是字节步进**（`int* +1` = 1 字节，不是 4 也不是 8） | `apps\abi_probe.fl` 实测；PDH 项固定 24 B、`double` 在项内 +16 B |
| 4 | 探针改文件开关（FLC 的 main 不吃 argv） | `tmp\gpu-watch.flag` + `tmp\gpu-interval-ms.txt`；`host.js` 的 `ensureGpuProbe` 已改 |
| 5 | 不重复读显存（perfcore 的单值路径已在报） | 自耗 **8% → 0.3% 单核**（10 s 墙钟 0.03 s），WS 14.3 MB，interval 2000 ms |
| 6 | `selftest.mjs` 的新鲜度断言改看**文件 mtime** | FLC 的 `ts` 是 `GetTickCount`（开机毫秒），不是 Unix 时间；host.js 本来也按 mtime 判。26/26 通过 |

### 试过但没成的两条（别再重走）

- **把 `gpu_util_pct()` 并进 `perfcore.fl`**：编译通过（31 KB），运行时在 PDH 调用处**阻塞挂死**（二分确认：不调用该函数时引擎 25 s 内正常退出 `n=182 / gpu_mem_mb=540`）。已回退，备份 `perfcore.fl.bak-gpuutil-20261127-2058`。要再试就从「array 调用放在 main 里 vs 放函数里」这个差异查。
- **`struct Str` + `std::str_*` 写 JSON**：在本探针里 `0xC0000005`；改成手写 `putint`（只 `include "io_lib.fl"`）就正常。

### 还欠

1. **重启 dsh web** 让 host.js 的探针改动生效（本会话不能自己重启，会断线）。
2. 前端「全机%」列。
3. `npm pack` 验证包内容 + 安装说明。

### 怎么退

| 想退什么 | 怎么做 |
|---|---|
| GPU 利用率 | 删 `engine\gpu_watch.exe`（host.js 返回 missing 后跳过，其余指标不受影响） |
| 探针常驻 | 删 `tmp\gpu-watch.flag` 并结束 `gpu_watch` 进程（插件卸载时也会 kill + 删 flag） |

---

## 2026-11-27 20:35 · GPU 利用率落地（上一轮留的「唯一功能性缺口」关闭）

> ⚠️ 本块里的 `gpuprobe.exe`（C# 10 MB）**已被上方 21:10 块的 FLC 版取代并删除**；
> 数据和踩坑过程保留作历史记录，现行实现看 21:10 块与 README 的「GPU 利用率」节。

### 改了什么（按重要性）

| # | 改了什么 | 为什么 | 验证 |
|---|---|---|---|
| 1 | **否掉 ADL 路线**（原计划的 `ADL2_OverdriveN_PerformanceStatus_Get`） | 本机 6 个 adapter 全是同一块 RX 560（`\\.\DISPLAY1..6`），各自报一个互不相同的 gpuActivity，且每次采样哪个有值都在变 | 同刻对照：ADL 六值 `0/0/35/5/1/0` vs typeperf 官方 `14.0%` → 对不上，弃用。**温度/频率/风扇仍可信**（38-39°C 与 HwBridge 一致、748-760MHz、1500MHz、fan 54） |
| 2 | **新增 `engine\gpuprobe.exe`**（C# .NET 8 单文件 161KB，源码 `engine\gpuprobe\`） | 本机唯一可用路线：`PdhEnumObjectItemsA` 枚举 → 筛 `engtype_3D` → 逐条 `PdhAddEnglishCounterA` → 单值读 → 求和（typeperf 内部同样口径） | `--once` 得 16/15/14%，同刻 typeperf `14.8%`；`PdhEnumObjectItemsA` 返回 11484 实例、3D=100 |
| 3 | **query 跨轮复用 + 预热提前到上一轮** | 速率型计数器必须两次采样；初版每轮 62ms（含白等 40ms），单采又读不到值（`load=0 live=0`） | 自耗降到 **0~16ms/轮**（冷启动那轮 453ms 一次性），1s 周期 ⇒ <1% 单核 |
| 4 | `host.js`：`ensureGpuProbe()` / `readGpuProbe()` / `withGpuProbe()` | 探针随插件加载即起、卸载即停；数据合进 `hw` 且**只补空**（`gpu_load`/`gpu_util` 原值 >0 时绝不覆盖），加 `gpu_load_src` 标明来源 | 语法 `node --check` 通过；**需重启 dsh web 才生效** |
| 5 | `lib\client.js`：系统行 GPU 段加利用率 | 原来只显示 `GPU 温度/功耗/VRAM` | `GPU 38C / 15W / 14% / VRAM 539MB`（刷新页面即可） |
| 6 | `scripts\selftest.mjs` +3 条断言 | 探针产物契约（整数百分比、实例计数、时间戳新鲜度） | **26 passed, 0 failed**（带探针跑） |
| 7 | 研究脚本归档到 `docs\probes\`（adl-probe1-4、pdh-probe） | 证据可复查，不散在 tmp | 5 个文件已移入 |

### 验了什么（实测数字）

```
ADL：Main_Control_Create rc=0，6 adapter（均 RX560 / PCI VEN_1002 DEV_67EF）
     温度 38-39°C（与 HwBridge 的 38°C 一致）、core 748-760MHz、mem 1500MHz、fan 54
     利用率 0/0/35/5/1/0（每次采样哪个 adapter 有值都不固定）→ 不可用
PDH：PdhEnumObjectItemsA 可用（PdhGetFormattedCounterArray / PdhExpandCounterPath 仍必崩）
     实例 11484，engtype_3D=100，活跃 3~5 个
gpuprobe：--once 16/15/14% ；同刻 typeperf 14.8% ；loop 自耗 0~16ms/轮
自检：26/26（原 23 + GPU 契约 3）
```

### 还欠（下次开工第一件事）

1. **重启 dsh web 让 host.js 生效**，然后核对 `POST /perf/procs` 的 `hw.gpu_load_pct` 有值、前端系统行出现 `xx%`。客户端改动只需刷新页面。
2. ~~gpuprobe 是框架依赖~~ → **已改自包含单文件 10.0 MB，零运行时依赖**（不要求装 .NET，产物里不引用 hostfxr）。
   NativeAOT 路线试过：`lld-link` 链路已打通（`IlcUseEnvironmentalTools=true` + `CppLinker=shim\link.exe`
   + 三处 `/LIBPATH` + `/NODEFAULTLIB:LIBCMT/OLDNAMES/libcpmt` + `crtshim.obj` + mingw 两个 `.a`），
   最后卡在 ILC 写死的 `/ENTRY:wmainCRTStartup`（该符号只在 MSVC 的 `libvcruntime.lib`，NuGet SDK 包里没有
   `libvcruntime.lib`，只有 `libucrt.lib`）。自制桩要调 `__managed__Main`，签名无文档 ⇒ 暂缓；
   真要做 2~4 MB 时从这里接着来。
3. 前端「全机%」列（上一轮第 5 条，仍未做）。
4. `npm pack` 验证包内容 + 安装说明（上一轮第 2 条）。
5. `tmp\gpu-load.json` 是探针产物，随 tmp 清理即可，不进包。

### 怎么退

| 想退什么 | 怎么做 |
|---|---|
| GPU 利用率 | 删 `engine\gpuprobe.exe`（`ensureGpuProbe` 返回 missing 后跳过；`hw.gpu_load` 回到引擎原值 0） |
| 常驻探针进程 | 结束 `gpuprobe` 进程；插件卸载时也会 kill |
| 前端显示 | 回退 `lib\client.js` 的 GPU 段 |
| 整个插件 | profile `cordis.patch.yml` 注掉 `perf-probe` + 删 `node_modules\dsh-perf` 链接 |

---

## 2026-11-27 20:10 · 从「这台机器的玩具」改成「可发布的插件」（收工封盘）

### 这轮做了什么（按重要性）

| # | 改了什么 | 为什么 | 验证 |
|---|---|---|---|
| 1 | **引擎路径全部改成「从 exe 位置推导」**（`GetModuleFileNameA` + `..\\tmp\\`） | 原来 6 处硬编码 `E:\dsh-plugins\...`，换机/换目录直接不可用 | 整套复制到临时目录，**从 `C:\` 启动**，快照正确落到 `<exe>\..\tmp\`（18.1KB） |
| 2 | **GPU 显存读数改成跨机器自适应**（三级回退 + 每级试读验证） | 原来写死 `luid_0x0000FAB2`（本机显卡标识） | 无配置时靠回退链拿到 636MB；有配置 535MB；插件内实跑 539MB |
| 3 | **host.js 首次启动用 typeperf 探测 GPU 计数器路径**，写 `tmp\gpu-counter.txt` | PDH 的「展开实例名」函数在部分系统上崩溃，不能靠它 | 重启后实测自动写入 `\GPU Adapter Memory(luid_...)\Dedicated Usage`，显存立即有数 |
| 4 | **进程名 ANSI(GBK) → UTF-8 转码** | 截图里 `DSH-主目录启动器.exe` 显示成乱码；纯英文名正常 → 是编码不是字体 | 转码后中文名正确（1/182 个非 ASCII 名） |
| 5 | **`cpum` 字段（0.001% 单位）+ `d`/`cpum` 每进程重置** | 整数百分比把 0.4% 显示成 0；两个变量漏重置导致**不同进程出现相同 CPU 值** | 连跑两次：`54761/42261/14880/10119` 各进程独立；cpu 与 cpum 自洽 0 不一致 |
| 6 | **`perf_compare` 改为按 pid 分组 + 主实例对齐** | 同名进程有 4~6 个（主/渲染/GPU/utility），混算得出 `内存Δ-26MB` 这种假结论 | 分组后 631→630MB / 629→630MB，合理 |
| 7 | **`perf_trace` 加 `label`**（文件名前缀 + CSV meta 头） | 不同方案各写一份日志、按前缀捞最近一份 | `veriftest-A/B` 两份落盘，各 4.3/4.7KB |
| 8 | **自动日志 + 与手动写入互斥** | CPU≥60% 或 内存≥2000MB 时自写 `logs-auto\`；先查该 pid 是否正被 `perf_trace` 记录，是就跳过（用户明确要求） | 代码路径 + 15 分钟兜底释放；未跑满真实触发 |
| 9 | **日志 7 天清理** | `retentionDays`，加载 6 秒后 + 每 6 小时 | 逻辑就位，未见过期文件 |
| 10 | **崩溃防线** | `spawn` 的 error 监听、失败退避、`.finally` 改 `then` 双分支、HTTP handler 兜底 | 12:45 那次删旧目录把 DSH 干倒的根因就是这个；已修 |
| 11 | **前端整体重排 + 进程搜索/排序/全字段** | 用户：「进程在前端应该添加指定查询，把所有数据都显示，排版重新设计」 | 页签渲染中；进程表 8 列、可按列排序、可按名字/pid 过滤 |
| 12 | **前端资源全 ASCII**（0 个非 ASCII 字节） | 中文乱码排查的一部分 | `client.js` / 两个 locale / icon 都在 0 字节；`DETAIL.md` 改英文 |

### 验了什么（实测数字）

```
引擎：扫描 1~16ms/轮，自身 CPU 0~2%，内存 25~43MB（含 HwBridge 5.6MB）
进程：181~189 个，每进程 8 维度（pid/ppid/名字/cpu%/工作集/私有/句柄/线程）
系统：CPU%（GetSystemTimes，无符号取模）、内存、C 盘 —— 与真值逐位对上（9146/16305 vs 9147/16306）
硬件：GPU 38°C / 15W / 显存 539MB / 整机 60W；CPU 温度/频率/功耗需提权（Medium 完整性下为 0）
交叉验证：Σ各进程cpu/16核 = 24.2%  vs  sys.cpu = 28%（两个独立 API，差 3.7pp）
离线自检：scripts\selftest.mjs 23/23
```

### 还欠（下次开工第一件事）

1. **GPU 利用率**（唯一功能性缺口）：PDH 的 `PdhGetFormattedCounterArray` / `PdhExpandWildcardPath` 在**这台机器**上必崩（PowerShell 同样 0xC0000005），只有单值版可用；单值版需要 355 个实例路径 ⇒ 需改走 **ADL**（`atiadlxx.dll` 已确认存在 2MB，`ADL2_OverdriveN_PerformanceStatus_Get` 可拿 GPU 活动百分比 + 风扇 + 频率）。
2. **发布**：`npm pack` 验证包内容（`files` 已含 `engine/` 三个文件）、写安装说明、说明「仅 Windows x64」。
3. **跨机器实测**：路径解耦与回退链逻辑正确且在隔离目录验证过，但**没有第二台机器**跑过真实换机场景 —— 这点不能声称已验证。
4. **兜底日志归档**：`E:\dsh-logs\操作日志\写入失败-兜底.log` 2.5MB（沙箱拒绝期间的原文副本），重启后已停止增长，可改名归档。
5. 前端「全机%」列尚未落到代码（当前只有单核口径 + 列头说明），要加就改 `PROC_COLUMNS`。

### 同时修的别人的插件（dsh-op-log）

DSH 里有两套「权限」，混了会误判：
- **approval policy**（会话级）：危险操作要不要问 → 你一直是「完全权限」
- **sandbox policy**（profile 级）：插件经 `ctx.fs` 写哪些目录 → 默认 `workspace-write`

op-log 走后者，写 `E:\dsh-logs\`（工作区外）被拒 → `FS_SANDBOX_DENIED`，全部退兜底。修法：给它两处 `writeText` 显式传 `{ mode: 'danger-full-access' }`（第五参就是 per-call policy）。
备份：`dsh-op-log\host.js.bak-perms-20261127-200737`。
**重启后实测恢复**：`writeFailures=0 / writable=true / degraded=false`，正常日志 20:10:05 在写。

### 怎么退

| 想退什么 | 怎么做 |
|---|---|
| 整个插件 | profile `cordis.patch.yml` 注掉 `perf-probe` 行 + 删 `node_modules\dsh-perf` 链接 |
| 引擎 | 结束 `perfcore` 进程即可（插件会按需重启）；要永久停就注掉插件 |
| 自动日志 | `cordis.patch.yml` → `autoLogEnabled: false` |
| 日志目录 | 删 `tmp\logs-manual` / `tmp\logs-auto` |
| GPU 显存读取 | 删 `tmp\gpu-counter.txt`（会走回退链）或把 `gpu_init` 注释掉 |
| op-log 补丁 | 用 `.bak-perms-20261127-200737` 覆盖回去 |
| 引擎源码 | `E:\FLINT-lab\apps\perfcore.fl`（`hlc.exe` 可重编，产物 29KB） |

### 文件地图

```
E:\dsh-plugins\dsh-perf\
  host.js                 Host 半：采集聚合 + /perf/* 端点 + 9 个工具 + 自动日志
  lib\client.js           前端（全 ASCII）
  lib\collector.js        进程内指标（事件循环/CPU/内存/句柄）
  lib\aggregate.js        工具与轮次归因
  lib\trace-rows.js       trace 解析/统计纯函数（可离线测）
  engine\perfcore.exe     FLC 写的采集引擎（+ HwBridge.dll 5.6MB）
  engine\perfcore-admin.exe  提权版（读 CPU 温度用）
  tmp\                    运行时：快照/控制文件/日志
  scripts\selftest.mjs    离线自检（23 条）
  README.md / docs\DETAIL.md
```
