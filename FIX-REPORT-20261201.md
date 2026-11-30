# dsh-perf 修复报告（2026-12-01）

> 范围：`ISSUES-20261130.md` 里的 **P0-5 / P1-1 / P1-2 / P1-5 / P1-6 / P1-7 / P1-8** 七条。
> 明确未动：P0-1、P0-2、P0-3、P0-4（要改 FLC 引擎源码或做鉴权设计），以及全部 P2 / P3（另一代理负责）。
> `ISSUES-20261130.md` 本身未改。未做任何 git 提交。
>
> 改动文件只有三个：`host.js`、`lib/logstore.js`、`ui/panel.html`。
> 仓库里其余 modified 文件（README.md / cordis.patch.yml / docs/DETAIL.md / locale/*.json / package.json）
> 是并行代理的 P2/P3 文档工作，不在本次改动内。

---

## 0. 一句话结论

七条全部修完并**用真代码跑过验证**（不是只跑静态断言）：面板四块出数且 GPU 显示真实百分比，
`perf_trace` 借用的采样间隔会归还，自动日志不再写重复行，`perf_logs` 能查到手动 trace，
`diag.gaps` 能说出引擎/DLL/Ring0 三类降级。发版门禁 `selftest 84 passed, 0 failed` + `doc-check 全部通过`。

| 编号 | 文件 | 位置 | 一句话 |
|---|---|---|---|
| P0-5 | host.js | 1511–1608（借用/归还）、1611（`traceCollect`） | 进 trace 前读旧 interval，`try/finally` 写回；旧值文件不存在则写回 `cfg.engineIntervalMs` |
| P1-1 | ui/panel.html | 193–243（`block` / `toolTopText`）、290–350（四块） | `toolTop` 按对象处理；四块各自 try/catch，一块挂不再拖黑其余 |
| P1-2 | ui/panel.html | 226–243（`gpuPct`）、357–359 | 改读 `gpu_load_pct` → 回退 `gpu_util` → 再回退 `gpu_load/1000` |
| P1-5 | host.js | 1160–1180 | `eventProbe` 改成真环形：push 后超 10 就 shift |
| P1-6 | host.js | 863–878（记住 `j.ts`）、1002–1013（判 fresh） | 引擎没刷新就不记行；结算照做 |
| P1-7 | host.js + lib/logstore.js | host.js 2000–2010 / 2036 / 2387–2404；logstore 150–175 | `queryLogs` 支持目录数组，`perf_logs` 同时查 logs-auto + logs-manual |
| P1-8 | host.js | 622–674（`addGap` / `readSnapshotHw` / `probeGaps`）、2520（5 秒后再探一次） | 引擎缺失 / DLL 缺失 / 无 Ring0 权限都进 `gaps[]`，每条写清"影响什么" |

---

## 1. 逐条改动

### P0-5 `perf_trace` 改采样间隔后不复原

**改了什么**（`host.js:1511-1608`，新增 `host.js:1517 readIntervalMsFile()`）

`traceProcess` 里原来只有一行 `fs.writeFileSync(INTERVAL_FILE, intervalMs)`，改前不存旧值、结束后不写回 ——
`sample-interval-ms.txt` 是**常驻引擎**的节奏开关，于是一次 250ms 的 trace 会把它永久钉在 250ms。
现在：

1. 借用前 `const intervalBefore = readIntervalMsFile()`（读不到 → `null`）；
2. 采样与落盘整体收进 `try { return await traceCollect(...) } finally { ... }`；
3. `finally` 里 `const back = intervalBefore !== null ? intervalBefore : cfg.engineIntervalMs`，写回；
   写回失败会打一条 `console.error`（"还回去了没有"必须能被看见，不然下次 trace 会以为引擎本来就该这么密）；
4. 同一 `finally` 里顺手把 `manualTargets` 的注销也挪进来 —— 原来它写在正常路径上，
   `stats[0].name` / 写盘抛异常时互斥登记会留 15 分钟（自动日志对这些 pid 一直让位）。

顺带把取样/分组/落盘拆成 `traceCollect()`（`host.js:1611`）：`finally` 必须罩住**整个**调用，
包括"6 秒筛不到目标就提前 return"和"0 样本"这两种早退分支。

**怎么验证的**

宿主机上的 host.js 已加载（改文件不生效），所以把插件整份拷到 `tmp\_probe-plugin`，
用桩 `ctx` 跑**真代码**的 `apply()`（`engine\` 里没有 exe，`ensureEngine` 只走"引擎不存在"分支，
不会起进程；`tmp` 全在副本里）。脚本：`tmp\_probe-run.mjs`。

```
[P0-5] 借用前 interval=800 → 跑完 interval=800；trace ok=true 行数=8
[P0-5] 判定：PASS（回到旧值 800）
[P0-5] 无旧值文件时 → interval=500（期望 500 = 配置默认）；trace ok=true
[P0-5] 判定：PASS
```

两例都走的是 `intervalMs < cfg.engineIntervalMs` 的真分支（250 < 500、200 < 500），
第二例先把 interval 文件删掉，验证"旧值不存在 → 写回配置值"那一支。

### P1-1 面板 4 个区块永久空白

**改了什么**（`ui/panel.html`）

1. `panel.html:210 function toolTopText(toolTop)`：`recentTurns[].toolTop` 的真实结构是
   `{ 工具名: 毫秒 }` 对象（`lib/aggregate.js:114` 的 `open.toolTop[call.tool] = ... + ms`），
   原来 `(r.toolTop || []).map(...)` 直接抛 `TypeError`。现在用 `Object.entries` 取前 3 名，
   同时容忍数组形态（`[{name,ms}]`）以便老字段回退。
2. `panel.html:193 function block(name, fn)`：这才是"四块一起黑"的真正成因 —— 轮次表在
   `loadSnapshot` 中段抛异常，后面的工具耗时/慢事件/告警代码**根本没跑到**。现在每块各自
   `try/catch`，失败的那块在页脚 `#render-err`（`panel.html:120`）写明"哪一块 + 什么错"，其余照常出数。
3. 顺带修了同文件里同类显示问题（都属于"这块永远不好看/不好读"）：
   - 慢事件的 `at` 是 epoch 毫秒，原来直接当字符串显示成 `1796054319596`；新增 `timeText()` 格式化；
   - 慢事件的 `sessionId` 是完整 UUID，改成与别处一致的末 8 位。

**怎么验证的**

把 `ui/panel.html` 的 `<script>` 原样抽出来，在最小 DOM 桩里跑一遍，数据用宿主**真实**的
`/perf/snapshot`、`/perf/procs`、`/perf/diag`（脚本 `tmp\_panel-test.mjs`，输出存 `tmp\_panel-render.txt`）。

```
requests=12
--- #render-err : ""
--- 轮次 tbody ---
<tr><td class="">25</td><td class=""><span class="tag">ad99a3d1</span></td>…<td class="">pwsh 201221ms, write 147ms, edit 110ms</td></tr>
--- 工具耗时 tbody ---
<tr><td class="">pwsh</td><td class="num">201</td><td class="num">2758167ms</td>…<td class="num">0</td></tr>
--- 慢事件 tbody ---
<tr><td class="">edit</td><td class="num">1675ms</td><td class=""><span class="tag">6492fff1</span></td><td class="num">1</td><td class="num">23</td><td class="">00:01:35</td></tr>
--- 告警 tbody ---
<tr><td colspan="3" class="empty">无告警</td></tr>
--- proc-src : 来源 file · 快照 1005ms 前 · GPU 15.0%
```

（告警显示"无告警"是对的：本机此刻 `alerts.count=0`。）

**负对照**（证明这个 bug 真的存在、且验证手段能看见它）：把同一份 panel 里的 `toolTop`
改回老的数组写法，其余保持新代码：

```
[dsh-perf panel] 渲染失败 → 轮次开销：(r.toolTop || []).map is not a function
--- #render-err : "渲染失败 2 处：轮次开销：(r.toolTop || []).map is not a function…"
--- 轮次 tbody ---
（空）
```

即：老代码在真数据上必然抛 `TypeError`；现在这一抛被 `block()` 关在单块里，页脚指名道姓。

### P1-2 面板 GPU 恒显示 0.0%

**改了什么**（`ui/panel.html:226 gpuPct()`、`357`）

原来读 `p.hw.gpuUtil || p.hw.gpu` 再 `/1000`，三个真实字段一个都不命中（实测 `/perf/procs` 的 `hw`
键为 `gpu_load_pct:17 / gpu_util:17 / gpu_load:17000`），于是恒显 0.0%。现在按
`gpu_load_pct`（host `withGpuNormalize` 写的 PDH 整数百分比）→ `gpu_util`（引擎原值，同为整数百分比）
→ `gpu_load/1000`（×1000 定点）的顺序取值；三个都没数就显示 `—`，而不是骗人的 `0.0%`。

**怎么验证的**：同上 DOM 桩，`proc-src` 末段为 `GPU 15.0%` / `GPU 16.0%`（两次跑），
与真实 `hw.gpu_load_pct`（15~17）一致；负对照跑老写法时是固定 `0.0%`。

### P1-5 `eventProbe` 注释说"最近 10 条"，实际是"前 10 条"

**改了什么**（`host.js:1160-1180`）

条件从 `if (eventProbe.length < 10 && ...)` 改成先 push、再 `if (eventProbe.length > 10) eventProbe.shift()`，
注释也改成解释**为什么**要环形（一个"第一现场"探针如果永远停在加载时的头 10 条，
出事那一刻的事件永远进不来）。

**怎么验证的**（`tmp\_probe-run.mjs` 第 8 段，桩 `ctx.on` 捕获订阅回调后灌 15 条 `tool/call`）

```
[P1-5] 灌入 seq 901~915 后 diag.eventProbe = [906, 907, 908, 909, 910, 911, 912, 913, 914, 915]（10 条）
[P1-5] 判定：PASS（正好最近 10 条）
```

对照线上（仍是旧代码）的 `/perf/diag`：`count=10 seqs=639,642,643,646,674,677,681,684,696,699` ——
正是清单里"永远停在加载时头 10 条"的症状。

### P1-6 自动日志产生重复采样行

**改了什么**（`host.js:863-878` 记住 `j.ts`，`1002-1013` 判 fresh）

`autoTraceTick` 由宿主 tick（1000ms）驱动，引擎实际约 1.2s 一轮，两者不同步 → 同一个 `j.ts`
会被读到两次，而写进 CSV 的是 `Date.now()`，事后看不出来。现在与 trace 路径一致：
记住上一轮的 `j.ts`，相同就**跳过记行**（但下面的"结算"照做 —— 结算看墙钟，
把它一起跳过会让一段时间没新快照的段永远收不了尾）。CSV 列结构未改（清单说那是次要问题）。

**怎么验证的**（`tmp\_probe-run.mjs` 第 4 段：宿主 tick 250ms、假引擎 1200ms 写一次、跑 12 秒；
收尾时把快照写成"冷"但保持新鲜，让段按 `autoLogHoldSec` 落盘）

```
[P1-6] 引擎在窗口里刷新 10 次；宿主 tick 约 45 次；自动日志实际写 10 行
[P1-6] 判定：PASS（行数 10 ≤ 引擎刷新 10 次，没有重复行）
```

负对照（`PERF_NO_DEDUPE=1` 时把副本里那行 `if (!fresh) continue` 删掉，其余不变）：

```
[负对照] 已删除副本里的 if (!fresh) continue
[P1-6] 引擎在窗口里刷新 10 次；宿主 tick 约 45 次；自动日志实际写 50 行
```

同一个场景，50 行 vs 10 行 —— 重复行就是这么来的。落盘后的 CSV 行间隔也实测为 ~1000~1200ms（一行一轮）。

### P1-7 `perf_logs` 只读 `tmp\logs-auto`

**改了什么**

- `lib/logstore.js:150 normalizeDirs()` + `161 queryLogs(dirOrDirs, opts)`：`dir` 可以是字符串
  （**老调用点与 selftest 的 3 条断言照旧**，不加新断言）或字符串数组；混查时先合并候选文件、
  再按 mtime 全局倒序截 `maxFiles`，所以"最近写的优先"在多目录下仍然成立。
  回包 `dir` 仍给人看（多目录用 ` + ` 连接），另加 `dirs` 数组；`groups[].files` 改成按**完整路径**去重
  （两个目录里同名文件不会被算成一个）。
- `host.js:2000 queryLogsAll(args)`：`queryLogs([LOGS_AUTO_DIR, LOGS_MANUAL_DIR], args)`；
  HTTP `case 'logs'`（2036）与 `perf_logs`（2387/2404）都改走它，工具描述同步改成"自动日志 + 手动 trace 一起查"。

**怎么验证的**（`tmp\_probe-run.mjs` 第 6 段：先跑自动日志，再跑两次 `perf_trace` 产出 manual CSV）

```
[P1-7] logs-manual 文件数=2（fake.exe-20261201-000831.csv, fake.exe-20261201-000834.csv）
[P1-7] perf_logs 查到 matchedRows=28，files=3，目录=…\tmp\logs-auto + …\tmp\logs-manual
[P1-7] 判定：PASS（两个目录一起查且命中）
```

### P1-8 `gaps[]` 降级清单不完整

**改了什么**（`host.js:622-674`，`2520` 再探一次）

新增 `addGap()` / `readSnapshotHw()` / `probeGaps()`，在 `applyInner` 里 **diag 初始化完成后**调用一次，
5 秒后写诊断报告那一轮再调一次（那时引擎已经写出快照，才判得出"有没有 Ring0 权限"）。三条：

- `engine\perfcore.exe` 不存在 → 写清"进程级数据全部不可用：perf_procs 报错 / perf_trace 采不到样本 /
  family 恒 null，本进程 Node 指标不受影响"；
- `engine\HwBridge.dll` 不存在 → 写清"温度/功耗/显存/sys_pwr 全为 0，进程与系统层照常"；
- `hw.power.complete === false` → 写清"CPU 功耗不可读，sys_pwr 不含 CPU 部分（满载与空闲同值，会明显偏小），
  以管理员身份启动 DSH 可解，引擎会继承它的令牌"。

`addGap` 带 `includes` 去重，所以反复调用不会重复堆条目。

**怎么验证的**（`tmp\_probe-run.mjs` 第 7 段：副本里没有引擎与 DLL，快照 `hw.cpu_pwr=0`，GET `/perf/diag`）

```
[P1-8] /perf/diag gaps 共 4 条：
        - 宿主版本探测失败：版本相关判断全部跳过，只按能力运行
        - 采集引擎缺失：engine\perfcore.exe 不存在（多半被杀软隔离，或安装包不全）→ 进程级数据全部不可用…
        - 硬件桥缺失：engine\HwBridge.dll 不存在 → 引擎读不到硬件层：cpu_temp / cpu_clock / cpu_pwr…
        - 无 Ring0 权限（cpu_pwr 读不到）：CPU 功耗不可读，sys_pwr 因此不含 CPU 部分…
[P1-8] 判定：PASS（引擎/DLL/Ring0 三条都在）
[P1-8] deps.engineExe=false deps.hwBridge=false degraded=true
```

不误报的旁证：线上这台机器（引擎与 DLL 都在、以管理员启动）旧代码 `/perf/diag` 的 `gaps` 是 0 条；
新代码在这台机器上同样只会是 0 条（三条检查都通过），不会平白多出降级项。

---

## 2. 最终门禁（本次任务结束时实跑）

```
PS> node scripts\selftest.mjs
…
  PASS  scanStats 统计到 1 个文件

result: 84 passed, 0 failed
```

```
PS> node scripts\doc-check.mjs
…
  PASS  package.json 不含已删除的 lib/client.js

全部通过，可以发版
```

未新增断言（84 保持原样）——因为 `doc-check` 会拿 README 里"84 条断言"跟实跑数对齐，
而 README 属于另一个代理的 P2 范围，本次不动它，也就不能让断言数变。语法层面另做了
`node --check host.js` / `lib\logstore.js` / 抽出的面板脚本，三者均通过。
落盘输出留在 `tmp\_final-selftest.txt`、`tmp\_final-doccheck.txt`。

---

## 3. 遗留风险 / 本次没做

1. **没有跑真实宿主的端到端**：运行的宿主进程已加载旧 host.js，改文件不生效，按要求没重启宿主、
   没改 `C:\Users\20838\.dsh\profiles\`。所以 host.js 的行为证据来自"插件副本 + 桩 ctx"的
   集成测试（真代码、真接口、假引擎），面板证据来自"真端点数据 + DOM 桩"。
   重启 DSH 后的第一次 `perf_trace`（`intervalMs` 小于 500）与第一次 `GET /perf/diag`
   值得人眼复核一次：`tmp\sample-interval-ms.txt` 应回到原值、`gaps` 里不应出现引擎/DLL 两条。
2. **P1-6 的 CSV 仍无 `engineTick` 列**：清单说"事后查不出来"是次要问题，本次只堵住重复行，
   没改列结构（改列会牵动 `logstore.readRows` 与旧文件兼容）。
3. **`autoTraceTick` 在快照过期时提前 return（P1-4 范围）**：这会让"结算"也一起停 —— 引擎停写时
   半截段落不了盘。验证脚本里就是因为这个才必须"保持快照新鲜"才能让段收尾。
   这条属于 P1-4（引擎存活探测），本次没动，但做 P1-4 时应一并把结算挪到 stale 判断之前。
4. **并发写同一文件的冲突风险**：本次用"整段替换 `traceProcess`"的方式改 host.js（先写片段再按标记拼回）。
   另一个代理若同时在改 host.js（P3 的 `BAD_ENDPOINT` 清单、`clientModules`、版本区间单点），
   存在互相覆盖的可能。本次结束时核对过：`host.js:531 clientModules` 与 `BAD_ENDPOINT` 都还是原样，
   我的 7 处改动全部在位 —— 但最终合并前建议再看一眼 `git diff host.js`。
5. `tmp\_probe-run.mjs` / `tmp\_panel-test.mjs` 是一次性证据脚本，留在 `tmp` 下（已在 `.gitignore` 的
   通常忽略范围内，不进包），要不要固化成正式测试另说。

---

## 4. 最需要人复核的一处

**`host.js:1511-1608` 的 `traceProcess` 拆分 + `finally` 归还**。理由：

- 它是唯一"改错了会悄悄污染常驻引擎节奏"的改动：`finally` 里写回失败只打一条 `console.error`，
  不会抛错，也不会让 trace 失败 —— 线上若真写不进去，表现是"引擎节奏停在 250ms"而 trace 一切正常；
- 拆分 `traceCollect` 属于结构性改动（函数体整段搬移），虽然 `node --check` 与集成测试都过了，
  但如果将来有人在 `traceCollect` 里新增一个 `return`，必须确认它仍在 `traceProcess` 的 `try` 之内；
- 复核最简单的方法：跑一次 `perf_trace {match:"pwsh", durationSec:3, intervalMs:250}`，
  前后各 `cat tmp\sample-interval-ms.txt`，两次应一致（本机当前是 500）。
