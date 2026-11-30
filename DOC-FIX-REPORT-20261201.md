# DOC-FIX-REPORT-20261201 · P2（20 条）+ P3（6 条）

> 范围：只改文档与元数据（README / docs/DETAIL.md / locale / cordis.patch.yml 注释与取值 / package.json 的 `files` 与 `description`）。
> 未改任何代码逻辑（host.js / client.js / ui/panel.html / lib/*），未改 `ISSUES-20261130.md`，未提交 git。
> 每批改动后跑 `node scripts\doc-check.mjs`；最终 doc-check 与 selftest 均全绿（见文末）。

---

## 0. 改了哪些文件

| 文件 | 改动 |
|---|---|
| `README.md` | 19 处数字/口径/界面描述重写：进程数、引擎内存、引擎节奏、自耗、告警阈值、`autoLogEnabled`、client 体积、断言数、§9.3 界面、§12.1/§12.2 更新通道、§10.1/§10.2 体积账、§十一 已知限制（新增 3 条）、§十三 回退、§十四 目录结构、§十五 命令 |
| `docs/DETAIL.md` | 基本重写（英文）：删掉页签/浮窗/`POST /perf/*`/`aligned on largest memory peak`/`writes every 500 ms`，改为底栏 + 自托管面板、`GET\|POST` 双通、compare 按 `cpuMax` 选主实例、引擎实际节奏约 1.2 s、不提权时 `sys_pwr` 不含 CPU；补齐端点表、告警两类、`eventProbe` 环形语义、trap 目录修正 |
| `locale/zh.json` | `meta.description` 从「会话页签或可选浮窗」改为「窗口底栏状态条 + 自托管面板」，工具列表补全为 `perf_*`、端点写 `GET\|POST /perf/*` |
| `locale/en.json` | 同上（英文） |
| `cordis.patch.yml` | `autoLogEnabled: true → false`；`warnElP99Ms: 0 → 200`；`engineIntervalMs` 注释改成「配置值 ≠ 实际节奏，实测约 1.2 s/轮、自耗约 1.2%」；补 `autoLogFileWarnMb` 条目；删掉「500 = 25.9MB / 约 2.5% 单核」这类与实测不符的注释 |
| `package.json` | `description` 去掉「无 dsh.client 声明」，改成「`dsh.client` + `shell.bottom` slot，约 11 KB」；`files` 移除 `engine/perfcore-admin.exe` |

---

## 1. P2 逐条（原文 → 改后）

| # | 位置 | 原文 | 改后 |
|---|---|---|---|
| 1 | `cordis.patch.yml` | `autoLogEnabled: true`（代码默认 false，实际 false） | `autoLogEnabled: false`，注释写明「默认关：只有改成 true 并重启宿主才生效；`/perf/autolog` 运行时开关只在配置已为 true 时有用」 |
| 2 | README 配置表 | `warnElP99Ms \| 0 \| >0 时 p99 超阈值写一条宿主日志` | `200 \| 事件循环 p99 超过这个值（毫秒）记一条告警（同类 30 分钟最多一条），同时进 perf_alerts；0 = 关。常态 p99 在个位到几十毫秒，超过 200 ms 基本就是能感觉到的卡顿`。`cordis.patch.yml` 同步从 0 改 200，三处（代码默认 / patch / README）一致 |
| 3 | README:50 / :317 / :422 | 「常驻 39 MB」「常驻 40 MB」 | 「引擎启动常驻约 28 MB，常驻内存随时间增长（已知问题，见 §十一）」；§11 新增第 8 条「引擎常驻内存随时间增长…长时间运行定期重启 DSH 可拉回起点，`perf_series` 的 `metric: rssMb` 能看增长曲线」 |
| 4 | README:70 / :222 / :423 | 「1000 ms，单轮扫描 16 ms」「引擎写快照的间隔（500 ≈ 2% 逻辑核；1000 ≈ 1.4%）」 | 统一为「配置 `engineIntervalMs` 默认 500 ms；实测受硬件快照限制约 **1.2 s/轮**，其中进程扫描 1~16 ms；自耗约 **1.2% 逻辑核**，调小这一项不会按比例变快」 |
| 5 | README:400-403 | 「常驻 39 MB，扫描 16 ms/轮」「自耗 1000→1.4% / 500→2% / 250→2.9%」 | 换成四项实测表：31 KB 二进制 / 启动常驻约 28 MB / 单轮约 1.2 s / 自耗约 1.2% 逻辑核（删掉无法复现的 1.4%、2%、2.9% 三行） |
| 6 | README:16 / :83 / :260 / :421 | 「~195 个进程」与「185 个进程」并存 | 全部改为「**约 190 个进程**（随系统负载浮动）」；实测引擎快照 `n=190`（含 `[System Process]`），`Get-Process` 同一刻 195 |
| 7 | `package.json.description` | 「前端不依赖宿主前端模块系统（无 dsh.client 声明）」 | 「窗口底栏状态条（`dsh.client` + `shell.bottom` slot，约 11KB）、自托管面板 `/perf/panel` 与 GET\|POST /perf/* 端点」 |
| 8 | `host.js:536` `diag.client.reason` | 「前端走自托管静态页：不依赖 dsh.client / `__DSH_BOOT__` / slot API」 | **未改（代码文件）**；`client.js:20` 用 `__ModuleLoader__.load`、`:277` 用 `ctx.slots.inject('shell.bottom')`、`package.json` 有 `dsh.client` 声明 → 需代码侧修正，见 §3 |
| 9 | README:7 | 「只挂 `shell.bottom` 一行状态条（5 KB）」 | 「`shell.bottom`（`client.js`，约 11 KB，纯 ASCII）」，与实测 11,635 B 对齐；同时删掉「版本适配面缩到 tools + webServer 两个 service」的说法（实际还用到 `dsh.client` 声明与 `slots`） |
| 10 | README:577 | 「37 passed 才算过」 | 「84 passed 才算过」；与 :163「84 条离线自检」、:547「84 条断言」统一，实跑 `result: 84 passed, 0 failed` |
| 11 | README §9.3 | 「KPI 卡「进程 CPU 逻辑核」副标题…／进程表两列／表头 Σ逻辑核 225%／浮窗每行…」 | 重写成两张表：①底栏一行逐片段（`ds` / `main-thread` / `mem` / `el p99` / `tools` / `machine` / `pwr` / `check update` / `panel`）+ 变红变黄条件；②`/perf/panel` 的 KPI 卡（10 张）、趋势图与六个区块。界面事实取自 `client.js:178-271` 与 `ui/panel.html:179-205` |
| 12 | README §12.2（并带 §12.1） | 「首选 Host 端点 / 回落 浏览器直连 `fetchLatest()` 直接打 registry」「header 显示 `v0.1.3` + 橙色 ↑ 可升级，点开展开面板…」 | §12.1 只留一条通道：「Host 端点 `GET\|POST /perf/update`（`checkUpdate()` / `check-update.mjs` 同一实现），30 分钟缓存，`force=true` 绕过，`mode=preview` 预演适配」；§12.2 改成「只有一个手动 `check update` 按钮，点了才查」，五种状态（`check update` / `checking...` / `up to date` / `v<最新> available` / `check failed`）与悬停提示对照 `client.js:234-262`；`PKG_VERSION` 更正为 `CLIENT_VERSION` |
| 13 | `docs/DETAIL.md` | 页签 + 可拖动浮窗、`POST /perf/<endpoint>`、`aligned on largest memory peak`、`writes tmp\process-snapshot.json every 500 ms`、`诊断.ps1`（文件名写错） | 整篇重写（英文）：Three entry points 改为「bottom status bar（`shell.bottom`，3 s 轮询 `GET /perf/snapshot`）+ self-hosted panel（`ui/panel.html`，60 s 缓存）+ tools/HTTP」；新增「HTTP transport」段说明 `GET\|POST\|HEAD` 与全部 17 个端点；compare 改「main instance = highest `cpuMax`，memory only breaks ties，others 最多 3 个」；引擎节奏「configured 500, achieved ≈1.2 s，scan_ms 1–16 ms」；limits 补内存增长、1.2 s 粒度、告警只有两类、`eventProbe` 是最近 10 条的环形缓冲；诊断脚本名改为 `diagnose.ps1`；`tmp\traces\`（不存在的目录）删除 |
| 14 | `locale/zh.json` / `en.json` | 「用户在会话页签或可选浮窗里看…脚本用 POST /perf/*」 | 「界面是窗口底栏一行状态条（ds / main-thread / mem / el p99 / tools / machine / pwr）加 `自托管面板` 链接；agent 用 `perf_*` 工具、脚本用 GET\|POST /perf/* 拿的是同一份数字」 |
| 15 | README 工具表 `perf_alerts` 行 | 「日志文件/目录超阈值、写盘失败等告警 + 日志目录概览」 | 「两类告警（单个日志文件超 `autoLogFileWarnMb`、事件循环 p99 超 `warnElP99Ms`）+ 日志目录概览」。工具自身的 `description` 在 host.js，**未改**（见 §3） |
| 16 | README / DETAIL `eventProbe` | 清单记「注释说最近 10 条、实际是插件加载时的头 10 条」 | 复核发现代码侧已被另一代理改成真环形（`host.js:1109` `if (eventProbe.length > 10) eventProbe.shift()`），文档无需改口；DETAIL 明写「keeps the **last 10** tool/call / tool/result events as a ring buffer」 |
| 17 | README:546（旧除结构）+ `package.json.files` | README 写「perfcore-admin.exe 历史遗留、不再调用」，但 `files` 仍打包它 | `files` 移除 `engine/perfcore-admin.exe`；README 目录树删掉该行、§10.2 体积账删掉 26 KB 一行；§11 第 1 条改成「历史版本里另有一个带 `requireAdministrator` 的 `perfcore-admin.exe`，切换它并不能提升权限，因此已不再打包」；`npm pack --dry-run` 复验 24 个文件、不含该 exe（unpacked 6,206,315 B） |
| 18 | README:71 / :222-224 / DETAIL | 三处刷新口径互不一致（1000 ms / 500 ms / DETAIL 500 ms） | 全部统一为「配置 500、实测约 1.2 s、自耗约 1.2% 逻辑核」，README 与 DETAIL 交叉引用一致 |
| 19 | README §11 第 1 条 | 「以普通权限运行即可，此文件不会生成」（未验证） | 「未提权时不加载该驱动；文件是否残留取决于此前是否有管理员会话跑过，可手工删除」 |
| 20 | README §11 第 1 条 | 「普通权限下 `hw.cpu_temp / cpu_clock / cpu_pwr` 恒为 0」 | 「未提权时读到 0；已实测 4 进程拉满 CPU 100% 时 `sys_pwr` 61~62 W 不变（差值 0 W）。其它机型 / 其它 LHM 版本是否有例外未逐一验证，判断依据看 `hw.power.complete` 与 `hw.mask`，别只看数字」 |

### 顺手对齐的其它口径（同属「文档说 vs 实际做」，不额外计条）

- README:359「这就是 v0.1.2 把列名从单核% 改成逻辑核% 的原因」→ 去掉版本叙事，改成「底栏与面板统一用『逻辑核%』，并在悬停说明里写清口径」。
- README:227 / :523「页签上『自动记录』按钮」→ 界面上没有该按钮，改为「改 `autoLogEnabled: true` 并重启；运行时走 `/perf/autolog?enabled=false|true`（配置为 false 时不生效）」。
- README 配置表补 `autoLogFileWarnMb | 8`（代码里存在，文档漏列）。
- README 体积：`HwBridge.dll` 5.6 MB 与 §10.2 的 5.9 MB 打架 → 统一 5.9 MB（实测 5,872,128 B）；整包写 6.2 MB / gzip 2.9 MB（`npm pack --dry-run` 复验）；JS 体积 150 KB → 170 KB（实测 174,664 B）。
- README:617「`live-test.mjs` 20 passed」→ 该数字随宿主状态浮动，改成「打印 `result: N passed / M warnings`，退出码 1 = 有失败」。
- README 第 10 行「常驻 ~1.2 GB 是 DSH 全家（6 个进程）」→ 「6 个进程工作集合计约 1.8 GB（实测 `family.wsMb = 1839.5`，随负载浮动）」。

---

## 2. P3 逐条

| # | 项 | 结果 |
|---|---|---|
| 1 | `perfcore-admin.exe` 从 `files` 移除 | ✅ 已从 `package.json.files` 删除；README 目录树、§10.2 体积账、§11 说明同步；`npm pack --dry-run` 确认 24 个文件、无该 exe |
| 2 | `BAD_ENDPOINT` 可用端点清单过期（host.js，少列 marks/diag/logs/alerts/autolog） | ⛔ **需代码侧**：`host.js` 末尾 `default:` 里的提示串仍只列 `snapshot/series/turns/slow/marks/mark/procs/trace/compare/self/reset/debug`，缺 `diag` `logs` `alerts` `autolog`。文档侧已由 README/DETAIL 的完整端点表兜住 |
| 3 | `diag.services.clientModules` 永假（host.js:531） | ⛔ **需代码侧**：`services: { tools:false, webServer:false, clientModules:false }` 是初值，之后只回填 `tools` / `webServer`，`clientModules` 从不赋值，`/perf/diag` 里恒为 `false`（而 `client.js` 确实加载了 → 诊断会误导）。建议改成「按 `dsh.client` 声明 + `__ModuleLoader__` 是否进图」判定，或直接删字段 |
| 4 | `write-failed` 告警类型只存在于文案（host.js:2293 工具描述 vs 实际只有 `log-size-file` / `el-p99`） | ⛔ **需代码侧**（这是工具 `description`）：实际 `raiseAlert` 只调用两种 kind。README 工具表行已改口为两类；`perf_alerts` 的 description 需同步删掉「目录过大、写盘失败」 |
| 5 | 版本区间两份存放（host.js:604 `ENGINE_RANGE` 与 package.json `engines.dsh`） | ⛔ **需代码侧**：建议 host.js 直接读 `package.json.engines.dsh`（`PKG_VERSION` 已是这么读的），删掉 `ENGINE_RANGE` 常量，避免发版改一处漏一处。文档未列具体区间数值（README 用「声明范围」表述 + 诊断脚本给结论） |
| 6 | 僵尸服务 `R0perfcore-admin` 清理命令 | ✅ README §11 新增第 9 条：`sc.exe query R0perfcore-admin` → `sc.exe delete R0perfcore-admin`，说明「历史版本加载 WinRing0 时留下的服务项，指向已删除的目录，可以安全删除」；§十三 回退表加一行（含在用的 `R0perfcore`）。实测本机 `query` 返回 `STATE: 1 STOPPED`，与文案一致。**未执行 delete**（删服务属系统级改动，留给使用者） |

---

## 3. 需要代码侧配合的清单（供下一个代理）

1. **`host.js:536` `diag.client.reason`**：文案「不依赖 dsh.client / `__DSH_BOOT__` / slot API」与实现相反。`client.js:20` 用 `__ModuleLoader__.load({...})`、`:275` `inject: ['slots']`、`:277` `ctx.slots.inject('shell.bottom', ...)`，`package.json` 也有 `dsh.client` 声明。建议改成「前端只挂 `shell.bottom` 一行；完整数据走自托管面板 `/perf/panel`，不经宿主前端模块系统」。
2. **`perf_alerts` 工具 description**：「日志文件过大、目录过大、写盘失败」→ 实际只有 `log-size-file` 与 `el-p99` 两种（`host.js:865`、`:1028`）。建议改成「单个日志文件超 `autoLogFileWarnMb`、事件循环 p99 超 `warnElP99Ms`」。
3. **`BAD_ENDPOINT` 提示串**：补 `diag` `logs` `alerts` `autolog`（现缺 4 个）。
4. **`diag.services.clientModules`**：恒 `false`，建议实现判定或删字段。
5. **`write-failed` 告警类型**：只存在于文案，代码从不产生 —— 要么实现写盘失败告警，要么从文案里删。
6. **版本区间单一来源**：`host.js` 的 `ENGINE_RANGE = '>=0.2.0 <0.3.0'` 与 `package.json.engines.dsh` 双写，建议合并。
7. **`cordis.patch.yml` 挂载名**（本次未改，需确认）：插件自带 patch 里写的是 `name: 'dsh-perf'`，而运行中的 profile 用的是 `name: '@linlveo/dsh-perf'`；README §方式B 明确要求「挂载名要写成带 scope 的完整包名，否则前端会静默不出现」。若 bundle 安装路径真按这份 patch 走，前端列表会缺项 —— 建议统一为 `@linlveo/dsh-perf`（改的是配置值，不在本次授权范围内）。
8. **两处「traces 目录」措辞**：`perf_trace` 的 `out` 参数描述写「相对 traces 目录」，`compareTraces` 错误提示写「检查 traces 目录」，但实际落盘目录是 `tmp\logs-manual`（`LOGS_MANUAL_DIR`），不存在 `tmp\traces`。建议改文案为 `logs-manual`。
9. **`perf_trace` 采样间隔语义**：`intervalMs` 请求 250 时，引擎实际仍约 1.2 s 一轮；文档已改口「调小不会按比例变密」，代码侧若能在返回里稳定给出 `effectiveIntervalMs` 与告警更佳（已有该字段，可选）。

---

## 4. 没做的与理由

| 项 | 为什么没做 |
|---|---|
| `host.js` 的四条（`diag.client.reason`、`perf_alerts` description、`BAD_ENDPOINT`、`clientModules`、`write-failed`）+ 版本区间合并 | 都属于代码文件，按本次约束「不改代码逻辑」只登记，不落手 |
| `cordis.patch.yml` 的 `name: 'dsh-perf'` → `@linlveo/dsh-perf` | 属配置取值改动（会影响 bundle 安装后的加载行为），超出「注释」授权范围，改为列在 §3 第 7 条 |
| `tmp\traces` 不存在的路径 | 代码里的措辞问题（见 §3 第 8 条）；文档已按实际路径写 |
| 删除 `R0perfcore-admin` 服务 | 系统级改动（`sc.exe delete`），只提供命令与判断依据 |
| 未实证的「本机 8 物理核 / 16 逻辑处理器」「RX 560」等机型描述 | 与当前实测一致（`cores: 16`），保留 |
| `README` §8.2「GPU 利用率按时间控频（每 5 s 一次）」 | `host.js` 注释另有一说「每 5 轮开独立 query」，两说冲突且不在 P2 清单内，未改口；建议代码侧确认后统一 |
| `ISSUES-20261130.md` | 明确不改 |

---

## 5. 最终门禁输出

### `node scripts\doc-check.mjs`（exit 0）

```
== 版本一致 ==
  PASS  client.js 的 CLIENT_VERSION === package.json version
  PASS  README 头部版本 === package.json version
== 文档里的路径 ==
  PASS  engine\perfcore.exe
  PASS  engine\HwBridge.dll
  PASS  scripts\check-update.mjs
  PASS  ui\panel.html
  PASS  scripts\selftest.mjs
  PASS  scripts\live-test.mjs
  PASS  scripts\demo-load.mjs
== 数字口径 ==
  PASS  README 声明的工具数 === 代码里的工具数
  PASS  selftest 全部通过
  PASS  README 声明的断言数 === selftest 实际条数
== 端点覆盖 ==
  PASS  README 的端点表覆盖代码里全部 case
== 叙事与人称 ==
  PASS  README 无「开发日期戳」
  PASS  README 无「第一人称复数」
  PASS  README 无「开发机视角」
  PASS  README 无「开发过程叙述」
== 发版文件 ==
  PASS  README.md 存在
  PASS  LICENSE 存在
  PASS  package.json 存在
  PASS  cordis.patch.yml 存在
  PASS  diagnose.ps1 存在
  PASS  package.json 的 files 覆盖 diagnose.ps1
  PASS  package.json 的 files 覆盖 ui/panel.html
  PASS  package.json 的 files 覆盖客户端新位置 client.js
  PASS  package.json 不含已删除的 lib/client.js

全部通过，可以发版
```

### `node scripts\selftest.mjs`（exit 0）

```
result: 84 passed, 0 failed
```

### 打包复验（`npm pack --dry-run`）

```
files: 24          （无 engine/perfcore-admin.exe）
size: 3032220       unpacked: 6206315
```

---

## 6. 实测取值表（文档里每个数字的来源）

| 数字 | 来源 |
|---|---|
| 约 190 个进程 | `tmp\process-snapshot.json` 的 `n=190`；同一刻 `Get-Process` 195、`/perf/procs` `count=195` → 文档取「约 190」 |
| 引擎整轮约 1.2 s，`scan_ms` 1~16 | 快照 `wall_ms` 1219 / 1360，`scan_ms` 1 |
| 自耗约 1.2% 逻辑核 | 快照 `self_cpu = 1`（逻辑核口径整数百分比）、`/perf/snapshot` `family.cpuCorePct 134.3` |
| 引擎启动约 28 MB | 清单记录的启动值 27.7 MB；本次采样（运行 19 分钟）已 66 MB，仍在涨 → 文档写「启动约 28 MB，随时间增长」 |
| `warnElP99Ms` 默认 200 | `host.js:300 warnElP99Ms: 200` |
| `autoLogEnabled` 默认 false | `host.js:314 autoLogEnabled: false`；`/perf/snapshot` `autoLog.configEnabled=false` |
| 84 条断言 | `node scripts\selftest.mjs` → `result: 84 passed, 0 failed` |
| client.js 约 11 KB | `Get-Item client.js` → 11,635 B |
| 整包 6.2 MB / gzip 2.9 MB | `npm pack --dry-run` → unpacked 6,206,315 / size 3,032,220 |
| `HwBridge.dll` 5.9 MB | 5,872,128 B |
| JS（host+client+lib+locale）170 KB | 174,664 B |
| 底栏字段顺序 | `client.js:178-271`（`ds` → `main-thread` → `mem` → `el p99` → `tools` → `machine` → `pwr` → `check update` → `panel`） |
| 面板 10 张 KPI 卡 + 六区块 | `ui/panel.html:179-205`、`:83-113` |
| 面板 60 s 缓存 | `host.js:623-630` |
| compare 主实例按 `cpuMax`、others ≤3 | `host.js:1815-1825` |
| `eventProbe` 最近 10 条环形 | `host.js:1082-1109` |
| `R0perfcore-admin` 现状 | `sc.exe query` → `STATE: 1 STOPPED`、`WIN32_EXIT_CODE 1077` |
| DSH 全家 6 进程约 1.8 GB | `/perf/snapshot` `family.procs=6, wsMb=1839.5` |
