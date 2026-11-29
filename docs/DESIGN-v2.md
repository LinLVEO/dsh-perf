# dsh-perf 2.0 设计（重写版）

> 2026-11-29 起｜本文件是设计基线，不是实现记录。实现进度写 PROGRESS.md。
> 触发原因：页签在 DSH 0.2.2-rc.3 上不出现，插件侧无任何可观测手段；整理后发现缺的是三个维度：**宿主版本适配**、**联网更新**、**能力边界**。

## 0. 结论摘要

1. **内核不动**。`engine\perfcore.exe`(32 KB) + `perfcore-admin.exe`(26 KB) + `HwBridge.dll`(5.87 MB) + `lib\`(29 KB 纯计算) 与宿主版本零耦合，是本包最值钱的部分，重写只换壳。
2. **页签故障的机制真相**：client 模块 id = **包 manifest 的 name**，URL 是 combo 形式 `/plugins/??<id>/client.js,...&rev=<rev>`，能否出现只取决于页面 `__DSH_BOOT__` 图里有没有这条 entry。**改包名 = 改模块 id = 换一条图 entry**，靠赌命。所以必须有 host 侧自检，而不是靠人眼。
3. **版本适配 = 契约探测 + 显式降级 + 失败发声**，三条缺一条都不叫适配。不写"版本号 if/else"，写**能力矩阵**。
4. **联网更新 = 只读检查 + 预演 + 交给宿主执行**。插件不自己写 node_modules，不自己重启宿主。
5. **包名保持 `@linlveo/dsh-perf`**（2026-11-29 拍板），推新版即可；loader 行 id 仍是 `perf-probe`。
6. **前端两条腿**（2026-11-29 二次拍板：逃不开就退而求其次）：

   | 腿 | 位置 | 依赖 | 作用 |
   |---|---|---|---|
   | DSH 内 | `shell.bottom` 一行状态条（`client.js` **5.3 KB**） | client 模块（同页签那套，但只读端点） | 顺手看一眼 cpu/mem/el |
   | DSH 外 | `/perf/panel` 自托管静态页 | 只有 `webServer` | 完整面板，不经过前端模块系统 |

   契约原文（宿主 `slots` 表）：*"Full-width bottom content below all three columns. Its rendered height reduces the columns' available height; empty content reserves no space. The occupant owns its height, visibility, and controls. It receives no Session binding and remains mounted across main-panel navigation."*

   两条腿共用同一份端点数据；**前端加载失败只丢那一行，工具与端点照常工作**。
7. 已弃：页签（`conversation.view`）＋浮窗。旧实现留档 `client.full.js.bak`（46 KB）。

## 1. 现状与机制证据

### 1.1 资产盘点（实测）

| 层 | 文件 | 体积 | 与宿主耦合 |
|---|---|---|---|
| 物理采样 | `engine\perfcore.exe` / `perfcore-admin.exe` / `HwBridge.dll` | 32 KB / 26 KB / 5.87 MB | 无 |
| 计算 | `lib\collector.js` `aggregate.js` `logstore.js` `trace-rows.js` | 29 KB | 无（纯 JS） |
| 外壳 | `host.js` | 81 KB 单文件 | **强耦合** |
| 外壳 | `client.js` | 46 KB 单文件 | **强耦合** |
| 契约 | `package.json` / `cordis.patch.yml` | 1.7 KB / 1.5 KB | 强耦合 |
| 验收 | `selftest.mjs`(55 断言) / `live-test.mjs`(20) | 20 KB | 中 |

### 1.2 宿主契约面（读 `@deepseek-ai/dsh-client-modules` 源码得出）

| 事实 | 依据 | 对设计的影响 |
|---|---|---|
| client 模块 id = manifest `name` | `lib/index.js` `clientExportOf(packageName, pkg.exports)` | 改包名必须同时改 loader id，否则旧图 entry 悬空 |
| 模块 URL 是 combo：`??<id>/client.js,<id>/client.js.map&rev=<rev>` | `lib/index.js:263` | **普通路径探测 `404` 是正常现象**，不能用来判断"页签在不在" |
| `exactPackageSpecifier` 接受 `@scope/name` | `lib/client.js` 内 | scope 不是页签故障的必然原因 |
| `./client` export 必须存在 | `client-modules: ... declares dsh.client but exports no "./client"` | 已满足 |
| 是否需要立即加载由 `dsh.client.immediately` 决定 | `parseDshClient` | 现为 `true`，正确 |
| boot 图 `rev` 变化会触发整页插件更新暂停 | `ReleaseChangeGate` | 升级宿主后必须刷新页面，否则插件不换新版 |

### 1.3 现有更新机制（`host.js:210`）

`checkUpdate()` 读 npm registry → 返回 `{current, latest, hasUpdate, upgradeCommand, note}`，缓存 30 分钟，落 `tmp\update-check.json`。**只提示，不执行**；`note` 已是"装完必须重启 dsh web"。

## 2. 三条主线

### 2.1 版本适配

#### 2.1.1 探针（`compat\probe.js`）

启动时一次性收集，结果全程复用，并写 `/perf/diag`：

```js
probe = {
  host: { version, commit, installDir, profile },        // 来自 ctx 与 package.json 反查
  services: ['tools','webServer','clientModules','sessions','locale'],  // 实际可用
  tools: { register: 'ctx.inject' | 'ctx.tools.register' },
  endpoints: { mount: 'webServer' | 'none' },
  client: { moduleId, inBootGraph, declared: bool },      // 见 2.1.4
  slots: ['conversation.view','shell.overlay'],           // 宿主声明可注入的槽
  gaps: []                                                // 缺失项 + 影响
}
```

**只探能力，不判版本**。理由：本机 `F:\dsh\docs\upgrade-guide\` 不存在（0.2.2-rc.3 精简安装无升级指南），rc.5 已删除，没有静态比对对象。

#### 2.1.2 能力矩阵（`compat\matrix.json`）

```json
{
  "tools.register":   { "fallback": "ctx.inject(['tools'])", "impact": "无工具 = 全功能不可用" },
  "webServer.mount":  { "fallback": "none",                  "impact": "/perf/* 不可用，UI 只能走 IPC" },
  "clientModules":    { "fallback": "端点-only 模式",         "impact": "无页签、无浮窗" },
  "locale":           { "fallback": "内置 zh 文案",           "impact": "英文环境显示中文" }
}
```

#### 2.1.3 降级链（三级可用面，2026-11-29 定稿）

```
L0 完整：自托管面板 /perf/panel + 11 工具 + GET|POST /perf/* + /perf/diag
L1 无面板文件：11 工具 + 端点 + diag（panel.html 缺文件时回退内置最小页）
L2 只读：/perf/diag 报告缺什么                        ← tools 或 webServer 注入不上时
```

页签（`dsh.client`）**已从设计里移除**，不是降级项 —— 它在任何宿主版本上都不再是必需件。

**硬规矩**：降级必须打日志 + 在 `/perf/diag` 可见（`degraded: true` + `gaps[]`）。禁止静默。

#### 2.1.4 前端可达性自检（已实现）

自托管方案下，"前端能不能看"只剩两个确定判据，全部写进 `/perf/diag`：

- `panel.readable` / `panel.bytes` —— `ui/panel.html` 真读到了没有（读不到 = L1，回退内置最小页）
- `services.webServer` / `services.tools` —— 两个 service 注入成了没有

页签那套（`clientModules` + boot 图 + `__DSH_BOOT__`）**不再参与判断**：不去猜宿主的图，就不会被图坑。

#### 2.1.5 声明

```json
"engines": { "dsh": ">=0.2.0 <0.3.0" },
"peerDependencies": { "@deepseek-ai/dsh-client-modules": ">=0.2.0" },
"dsh": { "testedOn": ["0.2.2-rc.3"] }
```

README 写 tested-on 矩阵；未测版本不写"支持"。

### 2.2 联网更新

#### 2.2.1 三段式职责

| 段 | 做什么 | 谁执行 | 副作用 |
|---|---|---|---|
| `check` | 读 registry 元数据，比版本，缓存 30 min | 插件 | 无 |
| `preview` ✅已实现 | 拉**单版本 manifest**（registry 里已带 `engines` / `dsh` / `dist.integrity`，不必下 tarball），判定：包名一致 / `engines.dsh` 是否覆盖当前宿主 / 是否带前端 / 新旧 | 插件 | **零副作用**：不下载、不写 node_modules |
| `apply` | 交宿主 `plugin_manager`（0.2.2 起支持更新第三方包 + 热更失败回滚），或提示手动 `dsh plugin add` | 宿主 | 宿主负责 |

**插件绝不直接写 `node_modules`，绝不自己重启宿主。**

#### 2.2.2 版本门

`preview` 阶段必须回答三问，答不出就不给"可更新"：

1. 新版的 `engines.dsh` 是否覆盖当前宿主版本？
2. 新版的 `dsh.client` 声明与当前 `clientModules` 是否兼容？
3. 新版 `package.json` 的 `name` 是否与当前 loader id 一致（改名会被当成新插件，双份加载）？

#### 2.2.3 状态与回滚

`tmp\update-state.json`：`{ current: {version, sha256, installedAt}, lastCheck, pending }`。
`apply` 前记录快照；失败时给出一行回退命令（`dsh plugin add <name>@<oldVersion>`）。

#### 2.2.4 命名冲突（需拍板）

联网查到的现状：

| 名字 | 归属 | 状态 |
|---|---|---|
| `@linlveo/dsh-perf` 0.1.3 | 你自己（11-28 05:37 发） | 已发布 5 个版本 |
| `dsh-perf`（npm） | 未注册（registry 404） | 可占 |
| `shutongX/dsh-perf` | 他人 GitHub 包，功能相近（per-plugin 成本） | 不占 npm 名 |
| `@linxin666/dsh-perf` 0.3.14 | 他人 npm 包 | 已占 |

**已拍板（2026-11-29）：走 (b)，保持 `@linlveo/dsh-perf`，推新版即可。**
理由：前端已改为自托管、不再依赖 client 模块 id，包名带 scope 不再有任何技术代价；换名反而丢掉已有 5 个版本的下载记录。

### 2.3 能力补充与优化

#### 2.3.1 补（缺口来自这次实际使用）

| # | 补什么 | 为什么 | 代价 |
|---|---|---|---|
| 1 | `/perf/diag`：宿主版本、可用服务、boot 图、降级原因 | 今天页签不出时**零可观测**，只能靠人眼 | S |
| 2 | `perf_steps`：按 step 粒度归因（现在只有 turn 粒度） | 一轮 20 步时 turn 太粗 | M |
| 3 | 会话维度：多会话并发时按 session 分离 | 现在全进程混算，多会话会串味 | M |
| 4 | `perf_trace` 后台模式：`async:true` 返回 job id + 完成通知 | 现在 `durationSec` 最长 120s 阻塞一次工具调用 | S |
| 5 | `perf_compare` 显式文件/run id 选择 | 按 label 前缀取"最近一份"，同名会串 | S |
| 6 | 告警出圈：`snap.alerts.count > 0` 时向当前会话注入一条 notice | 现在 agent 必须主动 `perf_alerts` 才知道 | S |
| 7 | 与 billing 插件联动（若装）：读它的 token 聚合，不重复采集 | DETAIL 已明确 token 不归本插件 | S |
| 8 | UI 上标"为什么不测磁盘 IO / GPU 利用率" | 现在只有 DETAIL.md 里写了，用户看不到 | XS |

#### 2.3.2 优化

| # | 优化 | 现状 | 目标 | 量化 |
|---|---|---|---|---|
| 1 | **工具描述瘦身** | 11 个 `perf_*` 的 description 平均 ~180 字，每轮都进 schema | 压到 ≤60 字，长规则移 `docs/TOOLS.md` + skill | 省 ~1300 token/轮 |
| 2 | `host.js` 拆分 | 81 KB 单文件 | 入口 ≤300 行 + 4 个模块 | 可读、可测 |
| 3 | `client.js` 拆分 | 46 KB 单文件 | manifest / slots / 组件 / 样式 / locale | 可替换单个视图 |
| 4 | 主题 token | 颜色硬编码 `#cd3131`/`#fff` | 取宿主 theme token，回退硬编码 | 深浅色都正常 |
| 5 | 采样默认值 | `tickMs 1000` + `engineIntervalMs 500`（常驻 25.9 MB / 2.5% 单核） | 引擎默认**按需启动**（有人调工具/开页签才起） | 空闲内存回到 ~0 |
| 6 | 断言台账 | 55 断言全靠手跑 | `selftest` 进 CI 门 + 每条断言带"依赖什么" | 腐坏可发现 |

## 3. 目标架构

```
dsh-perf/
  package.json          engines / testedOn / dsh.client
  cordis.patch.yml      自激活（保持现语义）
  host.js               ≤300 行：probe → 选 adapter → 注册 → 打一行自检
  compat/
    probe.js            能力探测（唯一读 ctx.* 的地方）
    matrix.json         能力 → 降级影响
    adapters/
      standard.js       0.2.2 基线契约
      legacy.js         缺失服务时的最小可用面
  core/                 ← 从 lib/ 收拢，零宿主 API
    collector.js  aggregate.js  logstore.js  trace-rows.js  snapshot.js
  server/
    tools.js            11 个工具定义（描述 ≤60 字）
    endpoints.js        /perf/* + /perf/diag
  update/
    check.js  preview.js  state.js
  ui/
    panel.html          自托管面板：单文件、原生 DOM、无构建 ← 前端正文
  client/               冻结：已删除 dsh.client 声明，留作将来可选增强（不参与版本适配）
  engine/               ← 不动
  scripts/              selftest / live-test / demo-load / check-update
  docs/                 DESIGN-v2.md（本文件）/ TOOLS.md / DETAIL.md
```

## 4. 分阶段

| 阶段 | 内容 | 产出 | 验收 | 工时 |
|---|---|---|---|---|
| **Ph0** ✅ | 只加诊断：`/perf/diag` + `ui/panel.html` + GET 路由 + `engines` 声明 + 移除 `dsh.client` | 自托管面板可用，diag 一行说清状态 | `GET /perf/diag`、`GET /perf/panel`、`GET /perf/snapshot` 三通路（**已完成 2026-11-29，待重启验证**） | 0.5 h |
| **Ph1** | 拆 `host.js` → `core/` + `server/` + 入口；11 工具描述瘦身 | 行为不变、schema token 降 | 旧 55 断言全绿 + 页签数据一致 | 1 轮 |
| **Ph2** | `compat/` + 降级链 + 自检日志 | 任一服务缺失都能起，且说清缺什么 | 手工删一个 service 注入后仍能 L1 启动 | 1 轮 |
| **Ph3** | `update/` 三段式 + 版本门 | `check` ✅ / `preview` ✅（拉单版本 manifest 判定，零副作用）/ `apply` 交宿主 | `GET /perf/update?mode=preview` 能回答「适不适合本机」 | 0.5 轮 |
| **Ph4** | `client/` 拆分 + 主题 token + 浮窗；能力补充 1/4/5/6 | UI 可维护 | 页签 + 浮窗 + 4 项新能力 demo | 1 轮 |

每阶段结束更新 `PROGRESS.md` 并留回退点（当前包已整份可复制回滚）。

## 5. 验收门（命令）

```powershell
cd E:\dsh-plugins\dsh-perf
node scripts\selftest.mjs                 # 55 断言（现基线，不许退）
node scripts\live-test.mjs                # 20 断言
node scripts\check-update.mjs --quiet     # 更新检查通路
node scripts\test-client-load.mjs         # client 模块在 node 里模拟加载
# 宿主侧（重启后）
curl http://127.0.0.1:<当前端口>/perf/diag     # 需带会话凭据
```

## 6. 已拍板 / 剩余未决

| 项 | 结论 | 日期 |
|---|---|---|
| 包名 | 保持 `@linlveo/dsh-perf`，推新版 | 2026-11-29 |
| 采集 | 保持常驻（不做按需启停） | 2026-11-29 |
| 前端 | 自托管静态页 `/perf/panel`，页签移出设计 | 2026-11-29 |
| 顺序 | 先 Ph0（代码已完成）→ 重启验证 → 再定 Ph1 节奏 | 2026-11-29 |

仍待定：Ph1 起要不要一次拆完 `host.js`（81 KB → core/server/入口），还是按能力分批搬。
