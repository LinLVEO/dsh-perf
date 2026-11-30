// @ts-check
/**
 * dsh-perf —— DSH 性能侦测台（Host 半）
 *
 * 干什么：把「DSH 到底把时间花在哪」变成可查的数字，两侧共用同一份数据：
 *   · 用户侧：会话页签「性能」（`lib/client.js`，可选浮窗）
 *   · Agent 侧：`perf_snapshot` / `perf_series` / `perf_slow` / `perf_turns` 等工具
 *   · 外部侧：HTTP `POST /perf/<endpoint>`（同一路由，脚本/curl 可直接取）
 *
 * 三层指标（这是设计重点，不是堆字段）：
 *   1. **系统层**：进程 CPU（逻辑核口径 + 全机口径）、RSS/堆、全机 CPU/内存、句柄数、定时器漂移
 *   2. **事件循环层**：p50/p99/max —— DSH 卡不卡看这个，不看 CPU 占用
 *   3. **归因层**：每轮 `wallMs = toolMs + modelMs`；每个工具的分位耗时与失败数
 *
 * 数据只来自公开事件（`session/event` 的 tool/call、tool/result、user/message、turn/end）
 * 与 Node 内置量（perf_hooks / process / os），不碰内部对象，不跑子进程。
 *
 * 落盘默认关闭（C 盘紧、且多数问题是即时排查）；config.dir 给目录即按天写 JSONL。
 */

import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { Collector } from './lib/collector.js'
import { Agg } from './lib/aggregate.js'
import { readTraceRows, summarizeRows, summarizeGroups, pickTargets } from './lib/trace-rows.js'
import { appendSegment, scanStats, queryLogs, parseTime } from './lib/logstore.js'
// ⚠️ 诊断符号必须起别名：本文件里有个 `function mark(args)`（perf_mark 工具实现），
// 直接 import 同名会把它遮蔽，mark(true) 会变成调用工具函数并返回对象 → 报告里出现 [object Object]。
import { describeError, writeReport, mark as diagMark } from './lib/diagnose.js'
// 端点防护（loopback + 副作用端点同源）与引擎健康判定都抽在 lib 里，
// 好让 selftest 直接跑判定，而不是只查源码里有没有这一行（那正是假绿门禁的来源）。
import { WRITE_ENDPOINTS, guardRequest } from './lib/http-guard.js'
import { createEngineHealth, pidsToSettle, stepEngineHealth, applySpawnPolicy, ENGINE_RESTART_AFTER_MS } from './lib/engine-health.js'
// WinRing0 内核服务的清理（P0-4）：进程退出时自己停服务 + 删服务项
import { cleanupWinRing0, describeCleanup } from './lib/winring0.js'
// 泄漏判定（斜率 + R²），纯函数，离线可测
import { judgeLeak, LEAK_DEFAULTS } from './lib/leakdetect.js'
// 句柄按类型对比与判读（Node/libuv 活动资源：Timeout / TCP / FSReqCallback …）
import { judgeHandles, diffByType, hintOf } from './lib/handles.js'

export const name = 'perf-probe'

const VERSION = 'perf-2026-11-27.3'

/**
 * FLC 引擎（perfcore.exe）的产物。
 * 为什么用文件而不是 HTTP/IPC：FLC 那边 main 不吃 argv、没有 server 能力，
 * 写文件是两个程序之间最便宜也最可调试的合同 —— `cat` 一下就知道引擎活着没。
 * 引擎每 interval 覆盖整份文件（原子性足够：消费方只读最新快照）。
 */
/**
 * 目录布局（插件自包含，全部落插件自己的 tmp，取名直白）：
 *
 *   <plugin>\engine\perfcore.exe        采集引擎（FLINT_CHAN 写的）
 *   <plugin>\engine\HwBridge.dll       硬件桥（必须跟 exe 同目录）
 *   <plugin>\engine\perfcore-admin.exe 提权版（可选）
 *   <plugin>\tmp\process-snapshot.json 引擎实时快照（每 sample-interval-ms 覆盖）
 *   <plugin>\tmp\resident-mode.flag    存在 = 引擎常驻采样
 *   <plugin>\tmp\sample-interval-ms.txt 采样间隔毫秒
 *   <plugin>\tmp\stop-after-rounds.txt 采 N 轮后自停（自检用）
 *   <plugin>\tmp\logs-manual\          手动/指定 trace 的 CSV
 *   <plugin>\tmp\logs-auto\            阈值触发、自动写的 CSV
 *
 * 用插件自身目录而不是硬编码盘符：junction / 换机迁移后仍然对得上。
 */
const PLUGIN_DIR = (() => {
  try {
    return fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)))
  } catch (error) {
    return path.dirname(fileURLToPath(import.meta.url))
  }
})()
const ENGINE_DIR = path.join(PLUGIN_DIR, 'engine')
const TMP_DIR = path.join(PLUGIN_DIR, 'tmp')
const ENGINE_EXE = path.join(ENGINE_DIR, 'perfcore.exe')
const SNAPSHOT_FILE = path.join(TMP_DIR, 'process-snapshot.json')
const RESIDENT_FLAG = path.join(TMP_DIR, 'resident-mode.flag')
const INTERVAL_FILE = path.join(TMP_DIR, 'sample-interval-ms.txt')
const LOGS_MANUAL_DIR = path.join(TMP_DIR, 'logs-manual')
const LOGS_AUTO_DIR = path.join(TMP_DIR, 'logs-auto')
/**
 * 自动日志的**运行时开关**（存在这个文件 = 暂停主动写盘）。
 * 为什么不只用 config：改 cordis.patch.yml 要重启宿主，用户想的是「随手一按就停」。
 * 文件在就停、删了就恢复，前端按钮和 curl 都能切，代价为零。
 * ⚠️ 暂停时不写盘，但内存里正在攒的那一段直接丢弃 —— 用户的意图就是「别再写了」。
 */
const AUTO_LOG_OFF = path.join(TMP_DIR, 'auto-log.off')
/**
 * 包名与版本：更新通道要用。
 * 版本**必须**从 package.json 读，不能在代码里抄一份 —— 发布时改了 json 忘了改代码，
 * 就会出现「本地 0.1.2 却报 0.1.1，永远提示有新版本」这种经典自欺。
 * 读不到（打包器裁剪 / 只带 host.js 的极端情况）就是 '0.0.0'，此时不提示更新。
 */
const PKG_NAME = '@linlveo/dsh-perf'
const PKG_VERSION = (() => {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))
    return typeof doc.version === 'string' ? doc.version : '0.0.0'
  } catch (error) {
    return '0.0.0'
  }
})()
/** 更新检查的缓存文件与有效期（30 分钟内不重复打 registry；手动 force 可绕过）。 */
const UPDATE_CACHE_FILE = path.join(TMP_DIR, 'update-check.json')
const UPDATE_TTL_MS = 30 * 60 * 1000
const UPDATE_TIMEOUT_MS = 7000
/** 超过这个年龄的快照视为「引擎没在写」。 */
const PROCS_STALE_MS = 3000
const ENGINE_TIMEOUT_MS = 20000
/**
 * GPU 利用率探针（engine\gpu_watch.exe，**FLINT_CHAN 写的 14.8KB 原生 exe，零运行时依赖**）。
 * 为什么是这个形态：
 *   · ADL 的 OverdriveN 在本机不可信（6 个 display adapter 各报一个值，与 typeperf 真值对不上）
 *   · PdhGetFormattedCounterArrayA 其实**能用**（老记录说必崩，真因是第一步传了 &buf、
 *     第二步又传了 &buf —— 见 gpu_watch.fl 头注释的三个坑）
 *   · 所以一条 \GPU Engine(*engtype_3D)\Utilization Percentage 就能求和，不需要枚举实例名、
 *     不需要句柄数组 ⇒ 不需要 .NET（曾用 C# 自包含做过一版 10MB，已废）
 * 数据来源：**perfcore.exe 自己算**（perfcore.fl 的 gpu_util_fresh：每 5 轮开一个独立 query、
 * 两次采样后读数组版计数器求和）。走到这一步的弯路都记在 PROGRESS：
 *   · ADL 的 OverdriveN 在本机不可信（6 个 display adapter 各报一个值，与 typeperf 对不上）
 *   · PdhGetFormattedCounterArrayA 其实能用（老记录说必崩，真因是第一步传 &buf、第二步又传 &buf）
 *   · 曾用 C# 自包含做过 10MB 探针、后来又有 14.8KB 的 FLC 独立探针 —— 都已删除，
 *     现在**没有任何额外进程**，插件侧只负责把引擎字段规整给前端（withGpuNormalize）
 */

/**
 * 按需跑一次 FLC 引擎。
 * 为什么是 spawn 而不是常驻：用户要的是「agent 调的时候才存在」——
 * 无自启、无常驻、跑完即退（实测 2.75s，其中 2.5s 是 LHM 初始化）。
 * 引擎的 exe 不带 admin manifest，所以从插件里 spawn **不会弹 UAC**。
 * 并发调用共享同一个 in-flight promise，避免同时起两个引擎打同一份数据。
 */
let engineInFlight = null
function runEngineOnce() {
  if (engineInFlight !== null) return engineInFlight
  engineInFlight = new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(ENGINE_EXE, [], { cwd: ENGINE_DIR, windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch (error) { /* 忽略 */ }
      reject(new Error('引擎超时（' + ENGINE_TIMEOUT_MS + 'ms）'))
    }, ENGINE_TIMEOUT_MS)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error('引擎退出码 ' + code + (err ? '：' + err.slice(0, 200) : '')))
      } else {
        resolve(out)
      }
    })
  })
  // 注意：`.finally()` 会返回一个**新的** promise，没人 catch 它时原 promise 的 reject
  // 会变成 unhandledRejection（Node 默认终止进程）。所以这里用 then(ok, err) 两分支清标志。
  const pending = engineInFlight
  pending.then(() => { if (engineInFlight === pending) engineInFlight = null },
    () => { if (engineInFlight === pending) engineInFlight = null })
  return pending
}

// ---------- 4e. 更新通道（npm registry 只读查询）----------
/**
 * 为什么不引第三方更新库：@stardustlc/dsh-updates 那类库把包名白名单写死在
 * policy.js 里（`if (!Object.hasOwn(PACKAGES, name)) throw 'unknown-package'`），
 * 只服务自家插件族；而 npm 这条通道本身极简 —— 一个 GET 就够：
 *
 *   GET https://registry.npmjs.org/<pkg>
 *     .dist-tags.latest        最新版本号
 *     .time[version]           发布时间
 *     .versions[v].dist.tarball 包地址
 *
 * 这条 GET 无需 token、无需 CORS 配置（registry 自己回 Access-Control-Allow-Origin: *），
 * 所以浏览器侧也能直接打，host 挂掉时前端有回落。
 *
 * 真正「装上去」这件事插件管不了也不该管：DSH 里由 plugin_manager / `dsh plugin`
 * （转发 pnpm）负责，装完要重启 dsh web。插件只负责「知道有新版本 + 把命令给到人」。
 */
function httpsJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-perf/' + PKG_VERSION + ' (update-check)' },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error('registry HTTP ' + res.statusCode))
        return
      }
      let buf = ''
      let size = 0
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) {
          req.destroy(new Error('registry 响应过大（>4MB），已放弃'))
          return
        }
        buf += chunk
      })
      res.on('end', () => {
        try { resolve(JSON.parse(buf)) } catch (error) { reject(new Error('registry 返回非 JSON')) }
      })
    })
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('registry 超时 ' + timeoutMs + 'ms')) })
    req.on('error', reject)
  })
}

export async function checkUpdate(args) {
  const a = args || {}
  const force = a.force === true
  if (!force) {
    try {
      const cached = JSON.parse(fs.readFileSync(UPDATE_CACHE_FILE, 'utf8'))
      if (cached && Date.now() - Number(cached.checkedAt) < UPDATE_TTL_MS && cached.value) {
        // ⚠️ 缓存里存着上次的 current（本地版本）。升级后若原样返回，前端 header 会显示旧版本号、
        // hasUpdate 也算错 —— 所以这两个字段每次按当前 PKG_VERSION 重算，只复用远端信息。
        const latest = typeof cached.value.latest === 'string' ? cached.value.latest : null
        return {
          ...cached.value,
          current: PKG_VERSION,
          hasUpdate: latest === null ? false : cmpVersion(latest, PKG_VERSION) > 0,
          cached: true,
          cacheAgeSec: Math.round((Date.now() - cached.checkedAt) / 1000),
        }
      }
    } catch (error) { /* 没缓存或读坏了，继续打 registry */ }
  }
  let doc
  try {
    doc = await httpsJson('https://registry.npmjs.org/' + encodeURIComponent(PKG_NAME), UPDATE_TIMEOUT_MS)
  } catch (error) {
    return {
      ok: false,
      name: PKG_NAME,
      current: PKG_VERSION,
      error: String(error && error.message ? error.message : error),
      hint: '离线或 registry 不通时不影响插件本体；手动升级命令始终可用：dsh plugin add ' + PKG_NAME + '@latest',
    }
  }
  const latest = doc && doc['dist-tags'] ? doc['dist-tags'].latest : null
  if (typeof latest !== 'string') {
    return { ok: false, name: PKG_NAME, current: PKG_VERSION, error: 'registry 文档里没有 dist-tags.latest' }
  }
  const versions = Object.keys(doc.versions || {})
  const release = (doc.versions && doc.versions[latest]) || {}
  const dist = release.dist || {}
  const value = {
    ok: true,
    name: PKG_NAME,
    current: PKG_VERSION,
    latest,
    hasUpdate: cmpVersion(latest, PKG_VERSION) > 0,
    publishedAt: doc.time && doc.time[latest] ? doc.time[latest] : null,
    unpackedBytes: typeof dist.unpackedSize === 'number' ? dist.unpackedSize : null,
    fileCount: typeof dist.fileCount === 'number' ? dist.fileCount : null,
    tarball: typeof dist.tarball === 'string' ? dist.tarball : null,
    versionCount: versions.length,
    recentVersions: versions.slice(-6),
    registry: 'https://registry.npmjs.org',
    homepage: 'https://www.npmjs.com/package/' + PKG_NAME,
    installCommand: 'dsh plugin add ' + PKG_NAME + '@' + latest,
    upgradeCommand: 'dsh plugin add ' + PKG_NAME + '@latest',
    /** 本机实测：0.2.x 的 install_bundle 链路缺 pnpm.mjs，只能走 CLI 转发 pnpm 这条 */
    note: '装完必须重启 dsh web（agent 不能自己重启宿主）。',
    checkedAt: Date.now(),
  }
  try {
    fs.mkdirSync(TMP_DIR, { recursive: true })
    fs.writeFileSync(UPDATE_CACHE_FILE, JSON.stringify({ checkedAt: Date.now(), value }, null, 2), 'utf8')
  } catch (error) { /* 缓存写不进去不影响本次返回 */ }
  return value
}

const DEFAULT_CONFIG = {
  /** 采样间隔（毫秒）。1000 够用；压到 250 会自己造开销。 */
  tickMs: 1000,
  /** 序列保留秒数（=点数）。900 = 15 分钟。 */
  retainSec: 900,
  /** 每个工具保留的耗时样本数（分位用它算，不做近似）。 */
  maxSamples: 1000,
  /** 超过多少毫秒算「慢工具」，进慢事件榜。 */
  slowToolMs: 800,
  /** 快照里带多少条最近轮次。 */
  turnWindow: 20,
  /** JSONL 落盘目录；空串 = 不落盘。 */
  dir: '',
  /** >0 时事件循环 p99 超阈值打一条宿主日志（30 秒最多一条，避免刷屏）。 */
  /**
   * 事件循环 p99 告警阈值（毫秒），0 = 关。
   * 默认 200：p99 超过 200ms 基本就是用户能感觉到的卡（本机正常值 20~60ms）。
   * 2026-11-30 从 0 改成 200 —— 之前这个信号只在 series 里躺着，没人会主动去翻。
   */
  warnElP99Ms: 200,
  /**
   * 常驻引擎的采样间隔（毫秒）。
   * 用户 2026-11-27 定：引擎常驻更好 —— 25.9MB 内存 + 5% 逻辑核（250ms）/~2.5%（500ms），
   * 换"随时有数、trace 不用预热"。500 是精度与开销的折中。
   */
  engineIntervalMs: 500,
  /** 自动日志：某进程 CPU 或内存超阈值时，引擎自己写一份 CSV（用户 2026-11-27 要求）。 */
  /**
   * 自动写盘**默认关**（用户 2026-11-28 定：这些日志他根本用不上）。
   * 打开方式二选一：① 前端页签 header 的「自动记录：关」按钮点一下（写 tmp\auto-log.off 反向标记）；
   * ② 这个配置改 true（要重启）。
   * 想临时看一眼数据，用 perf_logs 查已存的文件就够；要从现在开始记，再打开。
   */
  autoLogEnabled: false,
  /** 触发阈值：CPU 占**一条逻辑处理器**的百分比（0~100；多线程进程可超 100，这里按单线程口径设阈值） */
  autoLogCpuPct: 60,
  /** 触发阈值：工作集 MB */
  autoLogMemMb: 2000,
  /** 连续低于阈值多久算"这一段结束"（秒） */
  autoLogHoldSec: 5,
  /** 单段最长记多久（秒），超了就收尾另起一段 */
  autoLogDurationSec: 20,
  /** tmp 下日志保留天数（默认 7 天，超期自动删） */
  retentionDays: 7,
  /**
   * 单个日志文件的体积告警阈值（MB）。**只报警，不停止书写**（用户 2026-11-28 要求）。
   * 用户明确：告警目标是**单个文件**，不管目录总量 —— 目录大小由 7 天保留期自己滚，不需要盯着。
   */
  autoLogFileWarnMb: 8,
}

function stamp(ms) {
  const d = new Date(ms)
  const p = (n) => (n < 10 ? '0' + n : String(n))
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

function dayKey(ms) {
  const d = new Date(ms)
  const p = (n) => (n < 10 ? '0' + n : String(n))
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate())
}

/** trace 输出目录 */

/** 文件名用的紧凑时间戳。 */
function fileStamp(ms) {
  const d = new Date(ms)
  const p = (n) => (n < 10 ? '0' + n : String(n))
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

function round1(v) {
  return Math.round(v * 10) / 10
}

function pctOf(sorted, p) {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

/**
 * 版本范围判定：只认 `>=1.2.3 <2.0.0` / `^` 之外的最常见写法（空格分隔的若干约束）。
 * 认不出返回 null（= 无法判定），调用方必须如实说"unknown"，不许猜。
 */
function inRange(version, range) {
  if (typeof range !== 'string' || range.trim() === '') return null
  const parts = range.trim().split(/\s+/)
  for (const part of parts) {
    const m = /^(>=|<=|>|<|=)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(part)
    if (m === null) return null
    const op = m[1] === undefined ? '=' : m[1]
    const c = cmpVersion(version, m[2])
    if (op === '>=' && !(c >= 0)) return false
    if (op === '>' && !(c > 0)) return false
    if (op === '<=' && !(c <= 0)) return false
    if (op === '<' && !(c < 0)) return false
    if (op === '=' && c !== 0) return false
  }
  return true
}

/**
 * 更新预演（只读）：拉**某一条版本**的 manifest，回答「这版适不适合当前宿主」。
 *
 * 守三条：
 *   ① 不下载 tarball —— registry 的单版本 manifest 已经带 `engines` / `dsh` / `dist.integrity`，够判。
 *   ② 不写 node_modules、不重启宿主 —— 真要装就交给 `dsh plugin add` / 宿主 plugin_manager。
 *   ③ 判不出来就说 unknown，并列出为什么 —— 不允许"看着像能装"就放行。
 */
export async function previewUpdate(args) {
  const a = args || {}
  const hostVersion = typeof a.hostVersion === 'string' && a.hostVersion !== '' ? a.hostVersion : 'unknown'
  let version = typeof a.version === 'string' && a.version !== '' ? a.version : null
  if (version === null) {
    const base = await checkUpdate({ force: a.force === true })
    if (!base.ok || typeof base.latest !== 'string') {
      return {
        ok: false,
        current: PKG_VERSION,
        error: base && base.error ? base.error : '无法确定目标版本',
        hint: '也可以显式带 version 参数：GET /perf/update?mode=preview&version=0.2.0',
      }
    }
    version = base.latest
  }
  let doc
  try {
    doc = await httpsJson('https://registry.npmjs.org/' + encodeURIComponent(PKG_NAME) + '/' + encodeURIComponent(version), UPDATE_TIMEOUT_MS)
  } catch (error) {
    return { ok: false, current: PKG_VERSION, version, error: 'manifest 拉取失败：' + String(error && error.message ? error.message : error) }
  }

  const reasons = []
  let verdict = 'compatible'
  const degrade = (v) => { if (verdict === 'compatible') verdict = v }

  // ① 包名：改名的包会被宿主当成另一个插件（可能双份加载），这条不过直接 incompatible
  if (doc.name !== PKG_NAME) {
    verdict = 'incompatible'
    reasons.push('包名不一致：新版是 ' + String(doc.name) + '，当前是 ' + PKG_NAME + '（会变成两个插件同时跑）')
  } else {
    reasons.push('包名一致：' + PKG_NAME)
  }

  // ② engines.dsh：新版自称支持哪些宿主
  const want = doc.engines && typeof doc.engines.dsh === 'string' ? doc.engines.dsh : null
  if (want === null) {
    degrade('unknown')
    reasons.push('新版未声明 engines.dsh —— 无法判定宿主兼容性')
  } else if (hostVersion === 'unknown') {
    degrade('unknown')
    reasons.push('本机宿主版本探测不到，无法判定 ' + want + ' 是否覆盖')
  } else {
    const ok = inRange(hostVersion, want)
    if (ok === null) {
      degrade('unknown')
      reasons.push('新版范围写法认不出：' + want)
    } else if (ok === false) {
      verdict = 'incompatible'
      reasons.push('宿主 ' + hostVersion + ' 不在新版声明范围 ' + want + ' 内')
    } else {
      reasons.push('宿主 ' + hostVersion + ' 落在新版声明范围 ' + want + ' 内')
    }
  }

  // ③ 前端声明：决定装完要不要刷新页面
  const clientDecl = doc.dsh && doc.dsh.client ? doc.dsh.client : null
  if (clientDecl === null) reasons.push('新版无前端声明（纯后端，装完不用刷页）')
  else reasons.push('新版带前端（dsh.client.platform=' + String(clientDecl.platform || '?') + '），装完要刷新页面')

  // ④ 新旧
  const newer = cmpVersion(version, PKG_VERSION) > 0
  reasons.push(newer ? '比当前 ' + PKG_VERSION + ' 新' : '不比当前 ' + PKG_VERSION + ' 新（等于或回退）')

  return {
    ok: true,
    name: PKG_NAME,
    current: PKG_VERSION,
    version,
    hostVersion,
    verdict,
    newer,
    reasons,
    integrity: doc.dist && typeof doc.dist.integrity === 'string' ? doc.dist.integrity : null,
    tarball: doc.dist && typeof doc.dist.tarball === 'string' ? doc.dist.tarball : null,
    steps: verdict === 'incompatible'
      ? ['别装这一版：先升宿主，或等本插件发布覆盖当前宿主的版本']
      : [
        'dsh plugin add ' + PKG_NAME + '@' + version,
        '重启 dsh web（agent 不能自己重启宿主）',
        clientDecl === null ? '工具与端点立即可用' : '刷新页面以加载新版前端',
      ],
    note: '预演只读：没下载、没写 node_modules、没重启宿主。',
  }
}

/**
 * 比较 x.y.z[-pre]；返回 -1 / 0 / 1。只处理这几种形态，不引 semver 依赖。
 * 放在模块顶层并导出，好让 scripts/selftest.mjs 直接测到真代码（而不是测一份复制品）。
 * 规则：主次修订逐段比数字；一段为正式版、一段带预发布标记时，正式版更大。
 */
export function cmpVersion(a, b) {
  const sa = String(a).split('-')
  const sb = String(b).split('-')
  const na = sa[0].split('.').map((n) => Number(n) || 0)
  const nb = sb[0].split('.').map((n) => Number(n) || 0)
  for (let i = 0; i < 3; i += 1) {
    const x = na[i] || 0
    const y = nb[i] || 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (sa.length === 1 && sb.length === 1) return 0
  if (sa.length === 1) return 1
  if (sb.length === 1) return -1
  if (sa[1] === sb[1]) return 0
  return sa[1] < sb[1] ? -1 : 1
}

function applyInner(ctx, rawConfig) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, rawConfig || {})
  const collector = new Collector(cfg.tickMs)
  const agg = new Agg({
    maxSamples: cfg.maxSamples,
    retainSec: cfg.retainSec,
    slowToolMs: cfg.slowToolMs,
  })

  /** `/perf/mark` 打的标记：用来把某次实验（渲染、导入、批量操作）和曲线对齐。 */
  const marks = []
  let lastWarnAt = 0
  let tickErrors = 0
  const startedAt = Date.now()

  // ---------- 0a. 自检（backend-first：前端 = 自托管静态页，不再依赖宿主前端模块系统）----------
  /**
   * 为什么要有它：2026-11-29 页签在 0.2.2-rc.3 上不出现，插件侧零可观测，只能靠人眼猜。
   * 从这天起页签是**可选**，真正的前端是 `/perf/panel` —— 由本插件自己吐 HTML，
   * 版本适配面从「client 模块系统 + slot API + React」缩到「webServer 一个 service」。
   */
  const diag = {
    plugin: {
      name: PKG_NAME,
      version: PKG_VERSION,
      build: VERSION,
      node: process.version,
      platform: process.platform + '/' + process.arch,
    },
    host: { version: 'unknown', installDir: 'unknown', source: 'none' },
    services: { tools: false, webServer: false },
    client: {
      mode: 'self-hosted',
      page: '/perf/panel',
      tab: 'disabled',
      reason: '底栏通过 dsh.client 注册到 shell.bottom；完整面板走自托管 /perf/panel，不依赖宿主前端模块系统',
    },
    panel: { file: '', bytes: 0, readable: false },
    gaps: [],
    startedAt: new Date(startedAt).toISOString(),
  }

  /** 探宿主版本：多路尝试，全失败记 unknown（不算错，按能力继续跑）。 */
  function probeHost() {
    const out = { version: 'unknown', installDir: 'unknown', source: 'none' }
    try {
      const req = createRequire(import.meta.url)
      const p = req.resolve('@deepseek-ai/dsh-client-modules/package.json')
      // <install>/resources/app/dsh/node_modules/@deepseek-ai/dsh-client-modules/package.json
      const root = path.resolve(path.dirname(p), '..', '..', '..')
      out.installDir = root
      const pkgPath = path.join(root, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        if (typeof j.version === 'string') { out.version = j.version; out.source = 'package.json' }
      }
    } catch (error) { /* 走下一条路 */ }
    if (out.version === 'unknown') {
      try {
        const root = path.resolve(PLUGIN_DIR, '..', '..', '..')
        const pkgPath = path.join(root, 'package.json')
        if (fs.existsSync(pkgPath)) {
          const j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
          if (typeof j.name === 'string' && j.name.length > 0 && typeof j.version === 'string') {
            out.version = j.version
            out.installDir = root
            out.source = 'walk-up'
          }
        }
      } catch (error) { /* 保持 unknown */ }
    }
    // 桌面版（Electron）这条路：<安装目录>\resources\app\dsh\package.json
    if (out.version === 'unknown' && typeof process.execPath === 'string') {
      try {
        const base = path.dirname(process.execPath)
        const candidates = [
          // <安装根>\resources\app\dsh\package.json → 上 3 级回到安装根
          { rel: ['resources', 'app', 'dsh', 'package.json'], source: 'execPath/app/dsh', up: 4 },
          // <安装根>\resources\app\package.json → 上 2 级回到安装根
          { rel: ['resources', 'app', 'package.json'], source: 'execPath/app', up: 3 },
        ]
        for (const c of candidates) {
          const pkgPath = path.join(base, ...c.rel)
          if (!fs.existsSync(pkgPath)) continue
          const j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
          if (typeof j.version !== 'string' || typeof j.name !== 'string') continue
          out.version = j.version
          out.installDir = path.resolve(path.dirname(pkgPath), ...Array(Math.max(0, c.up - 1)).fill('..'))
          out.source = c.source
          break
        }
      } catch (error) { /* 保持 unknown */ }
    }
    if (out.version === 'unknown') diag.gaps.push('宿主版本探测失败：版本相关判断全部跳过，只按能力运行')
    return out
  }
  diag.host = probeHost()

  /**
   * 版本门：声明范围与实际宿主对照。
   * 判出"不在范围"**不阻止运行**（降级而不是拒绝） —— 直接拒绝会让人以为插件坏了，
   * 而实际它大概率还能用；把结论写进 gaps，人一看就知道该不该升级。
   */
  /**
   * 声明范围只保留**一个来源**：package.json 的 engines.dsh。
   *
   * 早期这里硬编码一份 `'>=0.2.0 <0.3.0'`，改 package.json 时很容易忘记同步 ——
   * 那样版本门、诊断脚本、npm 元数据会各自判一件事，用户看到三种说法。
   * 读不到 package.json 时才回落到这个默认值（正常安装不会走到）。
   */
  const ENGINE_RANGE = (() => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))
      const range = pkg.engines && typeof pkg.engines.dsh === 'string' ? pkg.engines.dsh : ''
      if (range !== '') return range
    } catch (error) { /* 回落 */ }
    return '>=0.2.0 <0.3.0'
  })()
  diag.versionGate = { range: ENGINE_RANGE, ok: null, note: '' }
  if (diag.host.version === 'unknown') {
    diag.versionGate.note = '宿主版本未知，无法判定'
  } else {
    const verdict = inRange(diag.host.version, ENGINE_RANGE)
    diag.versionGate.ok = verdict
    if (verdict === false) {
      diag.versionGate.note = '宿主 ' + diag.host.version + ' 不在声明范围 ' + ENGINE_RANGE + ' 内'
      diag.gaps.push(diag.versionGate.note + '：功能仍会尝试运行，但可能与预期不符')
    } else if (verdict === null) {
      diag.versionGate.note = '范围写法认不出：' + ENGINE_RANGE
      diag.gaps.push(diag.versionGate.note)
    } else {
      diag.versionGate.note = '宿主 ' + diag.host.version + ' 在声明范围内'
    }
  }

  // ---------- 0a-1. 依赖面降级项（P1-8）----------
  /**
   * 降级清单（`diag.gaps`）过去只覆盖 3 件事：宿主版本探测失败 / 版本不在范围 / 面板文件缺失。
   * 而真正会让人"看着有、其实没数"的三件事全都不在里面：
   *   · 引擎 exe 缺失 → 进程级数据永远空（perf_procs 报错、perf_trace 采不到、family 恒 null）
   *   · HwBridge.dll 缺失 → 温度/功耗/显存恒 0，但字段还在，看起来像"机器就是不发热"
   *   · 无 Ring0 权限 → cpu_pwr 恒 0、sys_pwr 不含 CPU（满载与空闲同值）
   * 这三件事只体现在 `deps.*` 布尔或数字 0 上，不查 deps 的人根本不会想到要看。
   * README 承诺"降级清单会告诉你降级了什么"，所以这里补齐 —— 每条都写清**影响什么**，
   * 因为 gaps 是给人看的，只写"引擎缺失"等于没说。
   */
  function addGap(message) {
    if (!diag.gaps.includes(message)) diag.gaps.push(message)
  }

  /** 读引擎快照里的 hw 段（只在"够新"时才认，旧数据不能用来判当前权限）。 */
  function readSnapshotHw(maxAgeMs) {
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      if (maxAgeMs > 0 && Date.now() - st.mtimeMs > maxAgeMs) return null
      const j = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'))
      return j.hw !== null && typeof j.hw === 'object' ? j.hw : null
    } catch (error) {
      return null
    }
  }

  /**
   * 探一遍依赖面（幂等，可反复调）。前两项是纯文件检查，加载时就能判；
   * 第三项要等引擎写出一份**新**快照才知道当前有没有 Ring0 权限，所以加载时判不出就先不写，
   * 5 秒后的诊断报告那一轮再判一次（那时引擎已经跑起来了）。
   */
  function probeGaps() {
    if (!fs.existsSync(ENGINE_EXE)) {
      addGap('采集引擎缺失：engine\\perfcore.exe 不存在（多半被杀软隔离，或安装包不全）→ 进程级数据全部不可用：'
        + 'perf_procs 报错、perf_trace 采不到样本、family（DSH 全家桶合计）恒为 null；'
        + '本进程的 Node 指标（perf_snapshot / perf_series）不受影响')
    }
    const bridge = path.join(ENGINE_DIR, 'HwBridge.dll')
    if (!fs.existsSync(bridge)) {
      addGap('硬件桥缺失：engine\\HwBridge.dll 不存在 → 引擎读不到硬件层：cpu_temp / cpu_clock / cpu_pwr、'
        + 'gpu_temp / gpu_pwr / 显存、sys_pwr 全部为 0；进程与系统层指标（CPU% / 内存 / 句柄）照常')
    }
    const hw = readSnapshotHw(10000)
    if (hw !== null) {
      const power = withGpuNormalize(hw).power
      if (power !== null && power.complete === false) {
        addGap('无 Ring0 权限（cpu_pwr 读不到）：CPU 功耗不可读，sys_pwr 因此不含 CPU 部分'
          + '（满载与空闲同值，会明显偏小，别当整机总功耗用）→ 以管理员身份启动 DSH 可解，引擎会继承它的令牌')
      }
    }
  }
  probeGaps()

  /** 自托管面板页：读 ui/panel.html（60 秒缓存），读不到给内置最小页（数据端点照常可用）。 */
  let panelCache = { at: 0, text: '' }
  // 端点防护的共享状态提前声明：diagReport() 与 HTTP 路由都要读它，放在前面可避免 TDZ。
  // 判定函数本体在 lib/http-guard.js（可被 selftest 真跑），这里只记状态。
  const httpGuard = { loopbackOnly: true, writeEndpoints: [...WRITE_ENDPOINTS], deniedTotal: 0, denied: {}, recent: [], allowed: 0 }
  // WinRing0 服务清理状态（P0-4）：提前声明，diagReport() 要读它
  const ring0Cleanup = { attempted: false, result: null }
  const PANEL_FILE = path.join(PLUGIN_DIR, 'ui', 'panel.html')
  function readPanelHtml() {
    const now = Date.now()
    if (panelCache.text !== '' && now - panelCache.at < 60000) return panelCache.text
    try {
      const text = fs.readFileSync(PANEL_FILE, 'utf8')
      panelCache = { at: now, text }
      diag.panel = { file: PANEL_FILE, bytes: Buffer.byteLength(text, 'utf8'), readable: true }
      return text
    } catch (error) {
      diag.panel = { file: PANEL_FILE, bytes: 0, readable: false }
      if (!diag.gaps.includes('ui/panel.html 读不到，已回退内置最小页')) {
        diag.gaps.push('ui/panel.html 读不到，已回退内置最小页')
      }
      return '<!doctype html><meta charset="utf-8"><title>dsh-perf</title>'
        + '<body style="font:13px ui-monospace,Consolas,monospace;padding:16px;line-height:1.6">'
        + '<h3>dsh-perf 面板文件缺失</h3>'
        + '<p>ui/panel.html 读不到。数据端点照常可用：<code>GET /perf/snapshot</code>、<code>/perf/procs</code>、<code>/perf/diag</code>。</p>'
        + '<pre id="d">…</pre>'
        + '<script>fetch("/perf/diag").then(function(r){return r.json()}).then(function(j){document.getElementById("d").textContent=JSON.stringify(j,null,2)}).catch(function(e){document.getElementById("d").textContent=String(e)})</script>'
    }
  }

  /** query 参数里的数字/布尔要还原类型，否则 topN="12" 会变成字符串比较。 */
  function coerceArg(raw) {
    if (typeof raw !== 'string') return raw
    if (raw === 'true') return true
    if (raw === 'false') return false
    if (raw !== '' && raw.trim() === raw && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
    return raw
  }

  /** /perf/diag：版本、可用服务、采样规模、降级清单 —— 一行 JSON 说清"现在是什么状态"。 */
  function diagReport() {
    // 面板文件状态不该依赖"有没有人访问过 /perf/panel"：首次查询时自己核一遍
    if (diag.panel.file === '') {
      try {
        const st = fs.statSync(PANEL_FILE)
        diag.panel = { file: PANEL_FILE, bytes: st.size, readable: true }
      } catch (error) {
        diag.panel = { file: PANEL_FILE, bytes: 0, readable: false }
        if (!diag.gaps.includes('ui/panel.html 读不到，已回退内置最小页')) {
          diag.gaps.push('ui/panel.html 读不到，已回退内置最小页')
        }
      }
    }
    return {
      ...diag,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      sampling: {
        points: agg.series.length,
        turns: agg.turnTotal,
        toolCalls: agg.toolTotal,
        alerts: alerts.length,
        tickMs: cfg.tickMs,
        engineIntervalMs: cfg.engineIntervalMs,
      },
      /**
       * 引擎存活状态（P1-4）：stale=true 时进程级/温度/GPU 显示的都是最后一次成功采样的值。
       * `downSec` 从**首次**异常算起，不因中途重启归零（否则 diag 上永远显示"只挂了 3 秒"）。
       */
      engineWatchdog: {
        stale: engineHealth.stale,
        downSec: engineHealth.downSec,
        interruptedSince: engineHealth.interruptedSince,
        restarts: engineHealth.restarts,
        recycleCount: engineHealth.recycleCount,
        spawnFailures: engineHealth.spawnFailures,
        reusedSkips: engineHealth.reusedSkips,
        backoffSkips: engineHealth.backoffSkips,
        lastRestartAt: engineHealth.lastRestartAt,
        lastOutageSec: engineHealth.lastOutageSec,
        lastReason: engineHealth.lastReason,
      },
      /** 依赖面清单：换宿主版本后一条命令看清"哪个能力没拿到"，带实际字节数（不是只有布尔） */
      deps: (() => {
        const size = (f) => {
          try { return fs.statSync(f).size } catch (error) { return -1 }
        }
        const bridge = path.join(ENGINE_DIR, 'HwBridge.dll')
        const panelBytes = size(PANEL_FILE)
        const engineBytes = size(ENGINE_EXE)
        const bridgeBytes = size(bridge)
        return {
          tools: diag.services.tools,
          webServer: diag.services.webServer,
          panelFile: panelBytes > 0,
          engineExe: engineBytes > 0,
          hwBridge: bridgeBytes > 0,
          panelBytes: Math.max(0, panelBytes),
          engineExeBytes: Math.max(0, engineBytes),
          hwBridgeBytes: Math.max(0, bridgeBytes),
          tmpDir: (() => {
            try { return fs.statSync(TMP_DIR).isDirectory() } catch (error) { return false }
          })(),
        }
      })(),
      degraded: diag.gaps.length > 0,
      /** 最近 10 条 tool 事件的原始结构（定位配对失败用，见 eventProbe 注释） */
      eventProbe,
      attribution: {
        toolTotal: agg.toolTotal,
        toolErrorTotal: agg.toolErrorTotal,
        turnTotal: agg.turnTotal,
        pendingCalls: agg.pending.size,
        openTurns: agg.openTurns.size,
        toolNames: [...agg.tools.keys()],
        eventCounts: Object.fromEntries(agg.eventCounts),
      },
      /** 端点防护现状：被拒的原因与次数都摆出来，别让人猜"为什么我的脚本 403 了" */
      security: {
        loopbackOnly: httpGuard.loopbackOnly,
        writeEndpoints: httpGuard.writeEndpoints,
        allowed: httpGuard.allowed,
        deniedTotal: httpGuard.deniedTotal,
        denied: httpGuard.denied,
        recent: httpGuard.recent,
        note: '全部端点只接受回环地址（127.0.0.0/8、::1、IPv4-mapped）；副作用与高成本端点（reset/autolog/trace/compare/mark/update/diag/procs/logs）另需同源：cross-site 与 same-site 直接拒，Origin/Referer 必须与 Host 一致，Host 必须是回环名且端口等于实际连接端口（挡 DNS rebinding），解析不出一律拒',
      },
      /** WinRing0 服务清理结果（P0-4）：退出时有没有真的把内核服务项删掉 */
      ring0Cleanup: { attempted: ring0Cleanup.attempted, result: ring0Cleanup.result },
      entrypoints: {
        panel: '/perf/panel',
        tools: ['perf_snapshot', 'perf_series', 'perf_slow', 'perf_turns', 'perf_procs', 'perf_trace', 'perf_compare', 'perf_mark', 'perf_reset', 'perf_logs', 'perf_alerts', 'perf_leaks', 'perf_handles'],
        http: ['/perf/snapshot', '/perf/procs', '/perf/series', '/perf/turns', '/perf/slow', '/perf/logs', '/perf/alerts', '/perf/leaks', '/perf/handles', '/perf/update', '/perf/diag'],
      },
    }
  }

  // ---------- 0a-2. 诊断报告（给人看的纯中文文件）----------
  const DIAGNOSE_FILE = path.join(TMP_DIR, '诊断报告.txt')
  let lastReportAt = 0
  let lastReport = { ok: false, file: DIAGNOSE_FILE, bytes: 0 }

  /**
   * 把诊断结论落成一份纯中文报告（30 秒节流）。
   *
   * 为什么写文件而不是只给端点：用户遇到"插件没反应"时，第一反应是找文件，
   * 不是开浏览器敲 /perf/diag。这份文件按「结论 → 环境 → 依赖面 → 降级项 →
   * 常见原因 → 下一步」排，不懂 DSH 的人也能照着走。
   */
  /**
   * 生成「给人看」的报告文本行。
   * 与 `/perf/diag` 的 JSON 同源（都吃同一个 diagReport 对象），
   * 所以"机器的准确值"和"人的解释"不会互相打架。
   */
  function reportLines(d) {
    const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B')
    const L = []
    L.push('dsh-perf 诊断报告')
    L.push('生成时间：' + new Date().toLocaleString('zh-CN'))
    L.push('')
    L.push('结论：' + (d.degraded ? '可以运行，但有 ' + d.gaps.length + ' 项降级（见第四节）' : '完整可用'))
    L.push('')
    L.push('一、环境')
    L.push('  插件版本      ' + d.plugin.version + '（build ' + d.plugin.build + '）')
    L.push('  宿主版本      ' + d.host.version + '（来源：' + d.host.source + '）')
    L.push('  宿主目录      ' + d.host.installDir)
    L.push('  运行环境      node ' + d.plugin.node + ' · ' + d.plugin.platform)
    L.push('  声明范围      engines.dsh = ' + d.versionGate.range)
    L.push('  版本门        ' + diagMark(d.versionGate.ok) + '  ' + d.versionGate.note)
    L.push('')
    L.push('二、依赖面（本插件要用到的宿主能力）')
    L.push('  tools 服务      ' + diagMark(d.deps.tools) + '        注册 11 个 perf_* 工具用')
    L.push('  webServer 服务  ' + diagMark(d.deps.webServer) + '        /perf/* 端点与自托管面板用')
    L.push('  面板文件        ' + diagMark(d.deps.panelFile) + '  ' + kb(d.deps.panelBytes) + '   ' + d.panel.file)
    L.push('  采集引擎 exe    ' + diagMark(d.deps.engineExe) + '  ' + kb(d.deps.engineExeBytes))
    L.push('  硬件桥 DLL      ' + diagMark(d.deps.hwBridge) + '  ' + kb(d.deps.hwBridgeBytes) + '   （缺了照样能跑，只是没有温度/功耗/显存）')
    L.push('')
    L.push('三、运行数据')
    L.push('  采样点 ' + d.sampling.points + ' · 轮次 ' + d.sampling.turns + ' · 工具调用 ' + d.sampling.toolCalls)
    L.push('  归因   toolTotal=' + d.attribution.toolTotal + ' turnTotal=' + d.attribution.turnTotal
      + ' pending=' + d.attribution.pendingCalls)
    L.push('')
    L.push('四、降级项')
    if (d.gaps.length === 0) L.push('  （无）')
    else for (let i = 0; i < d.gaps.length; i += 1) L.push('  ' + (i + 1) + '. ' + d.gaps[i])
    L.push('')
    L.push('五、常见原因 → 怎么办')
    L.push('  宿主版本不在范围  → 把宿主升/降到 package.json 里 engines.dsh 声明的区间，或等插件适配版')
    L.push('  tools 未注册      → 宿主没有 tools 服务：版本不匹配，或 profile 被重置')
    L.push('  webServer 未注册  → 同上；此时工具仍可用，只是面板与端点不可用')
    L.push('  面板文件缺失      → 插件目录残缺：重新安装，或从压缩包补回 ui/panel.html')
    L.push('  采集引擎缺失      → engine\\perfcore.exe 或 HwBridge.dll 被隔离：查杀软隔离区')
    L.push('  前端底栏不出现    → 页面 boot 清单里没有本插件：先刷新页面；仍不出就查 profile 的')
    L.push('                      cordis.patch.yml 是否被重置成 661 B（用插件管理页禁用第三方插件会触发）')
    L.push('')
    L.push('六、下一步')
    L.push('  安装前：跑插件目录下的 诊断.ps1（不依赖宿主是否已加载本插件）')
    L.push('  安装后：GET /perf/diag 拿机器可读版；本文件给人看')
    return L
  }

  /** 写「人看的」报告文件（30 秒节流）；机器看的走 `GET /perf/diag`。 */
  function writeDiagnoseReport(d, force) {
    const now = Date.now()
    if (force !== true && now - lastReportAt < 30000) return lastReport
    lastReportAt = now
    lastReport = writeReport(DIAGNOSE_FILE, reportLines(d))
    if (!lastReport.ok) console.error('[perf] 诊断报告写不了：' + lastReport.error)
    return lastReport
  }

  // ---------- 0b. 自动日志（阈值触发）+ 互斥 ----------
  /**
   * 用户 2026-11-27 要求：某进程占用过高时，引擎主动写一份日志。
   *
   * 关键约束（用户明确提的）：**先判断它是否正在被「指定写入」（perf_trace）记录** ——
   * 是就跳过，避免同一进程同一时段出两份数据。反过来，如果自动记录正在进行中，
   * 而该进程突然被指定 trace 接管，自动记录会立刻收尾落盘再让位。
   */
  const manualTargets = new Set() // 正在被 perf_trace 记录的 pid
  const autoTrack = new Map() // pid -> { name, rows, startTs, lastAbove, peakCpu, peakWs, reason }
  /**
   * 上一次**引擎**的快照序号（j.ts，GetTickCount 毫秒）。
   * 为什么需要（P1-6）：这个 tick 由宿主定时器驱动（cfg.tickMs = 1000ms），而引擎的真实节奏
   * 由 LHM 的硬件快照钉在 ~1.2s 一轮（P1-3）。两者不同步，于是每几轮就会有一轮读到**同一个 j.ts**，
   * 而我们又把 Date.now() 当 ts 写进 CSV —— 结果"看着像两条独立采样、其实是同一次引擎刷新"，
   * 事后完全查不出来（CSV 只有 9 列、没有 engineTick 列，列结构本次不动）。
   * trace 那条路径早就用 `j.ts === lastTs → continue` 挡掉了这种情况，这里补上同样的判断。
   */
  let autoTraceLastEngineTs = 0

  function finishAutoLog(pid) {
    const t = autoTrack.get(pid)
    if (t === undefined) return
    autoTrack.delete(pid)
    if (t.rows.length < 2) return
    // 2026-11-28 用户定：同一天同一进程**一个文件、追加写**（行里自带 ts/iso，
    // 文件名不必再编码时间）。原来一段一个文件，11 小时攒了 3700+ 个。
    try {
      const r = appendSegment(LOGS_AUTO_DIR, { name: t.name, pid, startTs: t.startTs, rows: t.rows })
      checkAutoLogSize(r)
    } catch (error) {
      console.error('[perf] 自动日志写盘失败：' + String(error && error.message))
    }
  }

  // ---------- 自动日志体积告警（只报警，绝不停止书写）----------
  const alerts = [] // 最近告警（内存环，供 perf_alerts 与前端红点）
  const alertLastAt = new Map() // key -> ts，同一种告警 30 分钟内只报一次
  const ALERTS_FILE = path.join(TMP_DIR, 'alerts.jsonl')
  /** 未读告警标记：存在就说明有 agent 该看的东西（外部巡检脚本/定时任务读它） */
  const ALERT_PENDING_FILE = path.join(TMP_DIR, 'alerts.pending')
  const ALERT_DEDUP_MS = 30 * 60 * 1000

  /**
   * 记一条告警。
   * @param {string} kind 'log-size-file' | 'el-p99'
   * @param {string} message 给人看的一句话
   * @param {object} detail 结构化细节（进 alerts.jsonl）
   */
  function raiseAlert(kind, message, detail) {
    const key = kind + '|' + JSON.stringify(detail || {})
    const now = Date.now()
    const last = alertLastAt.get(key)
    if (last !== undefined && now - last < ALERT_DEDUP_MS) return null
    alertLastAt.set(key, now)
    const item = { ts: now, at: stamp(now), kind, message, detail: detail || {} }
    alerts.push(item)
    if (alerts.length > 200) alerts.shift()
    try {
      fs.mkdirSync(TMP_DIR, { recursive: true })
      fs.appendFileSync(ALERTS_FILE, JSON.stringify(item) + '\n', 'utf8')
      // 未读标记：外部（定时任务 / AGENTS.md 钩子 / 脚本）看到这个文件就知道要叫 agent 看一眼。
      // 读目录比读全文便宜，所以单独放一个小文件，而不是让人去 tail alerts.jsonl。
      fs.writeFileSync(ALERT_PENDING_FILE, JSON.stringify({ at: item.at, kind, message, ts: now }) + '\n', 'utf8')
    } catch (error) { /* 告警写不进去也不能添乱 */ }
    return item
  }

  /**
   * 单文件超阈值 → 报警。**不改变采样与写盘行为。**
   * 只看单文件（用户 2026-11-28 明确）：目录总量交给 7 天保留期清理，不必盯。
   */
  function checkAutoLogSize(info) {
    const fileWarn = Number(cfg.autoLogFileWarnMb) || 0
    if (fileWarn <= 0) return
    if (info.bytes > fileWarn * 1024 * 1024) {
      raiseAlert('log-size-file', '单个日志文件超过 ' + fileWarn + 'MB：' + path.basename(info.file)
        + '（' + Math.round(info.bytes / 1024 / 1024 * 10) / 10 + 'MB），继续追加写入',
      { file: info.file, mb: Math.round(info.bytes / 1024 / 1024 * 10) / 10, limitMb: fileWarn })
    }
  }

  /**
   * 运行时开关：`tmp\auto-log.off` 存在 = 暂停。
   * 带 3 秒缓存 —— 每 tick 都 statSync 一次太浪费，而人工按按钮的延迟 3 秒无感。
   */
  let autoPausedCache = { at: 0, paused: false }
  function autoLogPaused() {
    const now = Date.now()
    if (now - autoPausedCache.at < 3000) return autoPausedCache.paused
    let paused = false
    try { paused = fs.existsSync(AUTO_LOG_OFF) } catch (error) { paused = false }
    autoPausedCache = { at: now, paused }
    return paused
  }

  /** 读写开关：enabled 省略时只查状态。 */
  function autoLogSwitch(args) {
    const a = args || {}
    if (a.enabled === true) {
      try { fs.unlinkSync(AUTO_LOG_OFF) } catch (error) { /* 本来就没有 */ }
    } else if (a.enabled === false) {
      try {
        fs.mkdirSync(TMP_DIR, { recursive: true })
        fs.writeFileSync(AUTO_LOG_OFF, 'paused at ' + stamp(Date.now()) + '\n', 'utf8')
      } catch (error) { /* 写不进去就维持原状 */ }
    }
    autoPausedCache = { at: 0, paused: false }
    const paused = autoLogPaused()
    if (paused) autoTrack.clear() // 暂停即丢弃未落盘的那一段
    let fileCount = null
    if (a.withCount === true) {
      // 只数文件（用户主动查时才做，快照每 2 秒一次不背这个账）
      try { fileCount = fs.readdirSync(LOGS_AUTO_DIR).length } catch (error) { fileCount = 0 }
    }
    return {
      ok: true,
      /** 最终是否在写盘 = 配置允许 且 没被运行时开关暂停 */
      enabled: cfg.autoLogEnabled && !paused,
      configEnabled: cfg.autoLogEnabled,
      paused,
      flagFile: AUTO_LOG_OFF,
      dir: LOGS_AUTO_DIR,
      fileCount,
      note: cfg.autoLogEnabled ? '' : '配置里 autoLogEnabled=false，运行时打开也无效；改 cordis.patch.yml 后重启才行',
    }
  }

  /** 自动日志的「结算」：超单段时长、或连续低于阈值够久，就收尾落盘。与快照新旧无关，必须无条件跑。 */
  function settleAutoTrack(now) {
    for (const pid of pidsToSettle(autoTrack, now, cfg)) finishAutoLog(pid)
  }

  /** 每个采样 tick 调一次：判定阈值、维护自动记录、处理互斥。 */
  function autoTraceTick() {
    if (!cfg.autoLogEnabled) return
    if (autoLogPaused()) {
      if (autoTrack.size > 0) autoTrack.clear() // 暂停期间不留半截段
      return
    }
    let j = null
    const now = Date.now()
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      /**
       * P1-4 修正（2026-12-01）：这里原来在快照偏旧时直接 `return`，把**结算**也一起跳过了。
       * 后果：引擎一挂，正在记的那一段永远收不了尾，数据全留在内存里（重启即丢），
       * 而"引擎挂了"恰恰是最该把已有数据写下来的时刻。
       * 结算看的是墙钟（超时 / 连续低于阈值），与引擎刷不刷新无关 ⇒ 先结算，再决定要不要采。
       */
      if (now - st.mtimeMs <= PROCS_STALE_MS) j = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'))
    } catch (error) { /* 没有快照：不采样，但结算照做 */ }
    if (j === null) {
      settleAutoTrack(now)
      return
    }
    const list = Array.isArray(j.list) ? j.list : []
    /**
     * 引擎这一轮到底刷新了没有：j.ts 是引擎的序号（GetTickCount 毫秒），它没变就是同一批数据。
     * 不刷新时**不再记行**，但下面的"结算"照做 —— 结算看的是墙钟（超时 / 连续低于阈值），
     * 与引擎是否刷新无关；把它一起跳过会让一段时间没新快照的段永远收不了尾。
     */
    const engineTs = Number(j.ts) || 0
    const fresh = engineTs === 0 || engineTs !== autoTraceLastEngineTs
    if (fresh) autoTraceLastEngineTs = engineTs
    for (const p of list) {
      // ① 已被指定写入占用 → 不重复记；之前若在自动记，立刻收尾让位
      if (manualTargets.has(p.pid)) {
        if (autoTrack.has(p.pid)) finishAutoLog(p.pid)
        continue
      }
      // ② 引擎没刷新：数据与上一轮逐字节相同，再 push 一行就是重复采样行
      if (!fresh) continue
      const cpu = Number(p.cpu) || 0
      const wsKb = Number(p.ws) || 0
      const cpuOver = cpu >= cfg.autoLogCpuPct
      const memOver = wsKb / 1024 >= cfg.autoLogMemMb
      if (!cpuOver && !memOver) continue
      let t = autoTrack.get(p.pid)
      if (t === undefined) {
        t = { name: p.name, rows: [], startTs: now, lastAbove: now, peakCpu: 0, peakWs: 0, reason: cpuOver ? 'cpu' : 'mem' }
        autoTrack.set(p.pid, t)
      }
      t.lastAbove = now
      if (cpu > t.peakCpu) t.peakCpu = cpu
      if (wsKb > t.peakWs) t.peakWs = wsKb
      t.rows.push({
        ts: Date.now(),
        engineTick: j.ts,
        pid: p.pid,
        name: p.name,
        cpu,
        wsKb,
        privKb: Number(p.priv) || 0,
        handles: Number(p.h) || 0,
        threads: Number(p.th) || 0,
      })
    }
    // ② 结算：超单段时长，或连续低于阈值够久
    settleAutoTrack(now)
  }

  /** tmp 下超期日志清理（默认 7 天）。 */
  function cleanupOldLogs() {
    if (!(cfg.retentionDays > 0)) return
    const cutoff = Date.now() - cfg.retentionDays * 24 * 3600 * 1000
    let removed = 0
    for (const dir of [LOGS_MANUAL_DIR, LOGS_AUTO_DIR]) {
      let files = []
      try {
        files = fs.readdirSync(dir)
      } catch (error) {
        continue
      }
      for (const f of files) {
        const full = path.join(dir, f)
        try {
          const st = fs.statSync(full)
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.unlinkSync(full)
            removed += 1
          }
        } catch (error) { /* 跳过被占用的 */ }
      }
    }
    if (removed > 0) console.log('[perf] 清理超期日志 ' + removed + ' 份（>' + cfg.retentionDays + ' 天）')
  }

  ctx.effect(() => {
    const first = setTimeout(() => cleanupOldLogs(), 6000)
    const daily = setInterval(() => cleanupOldLogs(), 6 * 3600 * 1000)
    return () => {
      clearTimeout(first)
      clearInterval(daily)
    }
  }, 'perf: 日志保留清理（默认 7 天）')

  // ---------- 1. 采样循环 ----------
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        autoTraceTick() // 阈值判定 + 自动日志（与手动 trace 互斥）
        engineWatchdog() // 引擎活着没：10s 记状态，30s 未恢复且是本插件起的就拉一次
        const point = collector.sample()
        point.toolTotal = agg.toolTotal
        agg.pushSeries(point)

        if (cfg.warnElP99Ms > 0 && point.elP99 >= cfg.warnElP99Ms) {
          const now = Date.now()
          if (now - lastWarnAt > 30000) {
            lastWarnAt = now
            console.warn('[perf] 事件循环 p99 ' + point.elP99 + 'ms 超阈值 ' + cfg.warnElP99Ms +
              'ms（CPU ' + point.procCorePct + '% / RSS ' + point.rssMb + 'MB）')
          }
          // 同时进告警（perf_alerts 能看到、页签/底栏会红）。
          // detail 只放稳定字段：raiseAlert 用 kind+detail 去重，数值进了 detail 就永远去不了重。
          raiseAlert('el-p99', '事件循环 p99 ' + point.elP99 + 'ms 超过 ' + cfg.warnElP99Ms
            + 'ms —— 这一轮多半能感觉到卡（CPU ' + point.procCorePct + '% / RSS ' + point.rssMb + 'MB）',
            { threshold: cfg.warnElP99Ms })
        }

        if (cfg.dir !== '') writeJsonl(point)
      } catch (error) {
        tickErrors += 1
        if (tickErrors <= 3) console.error('[perf] 采样异常：' + String(error && error.message))
      }
    }, cfg.tickMs)
    return () => clearInterval(timer)
  }, 'perf: 采样循环')

  // ---------- 2. 落盘（可选，按天轮转）----------
  let sink = { day: '', stream: null, error: '' }
  function writeJsonl(point) {
    try {
      const day = dayKey(point.ts)
      if (sink.day !== day) {
        if (sink.stream) sink.stream.end()
        sink.day = day
        sink.stream = null
        sink.pendingDay = day
        // 动态 import 只在这一支发生：不落盘时零开销
        import('node:fs').then((fs) => {
          import('node:path').then((path) => {
            const file = path.join(cfg.dir, 'perf-' + day + '.jsonl')
            try {
              fs.mkdirSync(cfg.dir, { recursive: true })
              sink.stream = fs.createWriteStream(file, { flags: 'a' })
            } catch (error) {
              sink.error = String(error && error.message)
            }
          })
        })
      }
      if (sink.stream) sink.stream.write(JSON.stringify(point) + '\n')
    } catch (error) {
      sink.error = String(error && error.message)
    }
  }
  ctx.effect(() => () => {
    if (sink.stream) {
      try { sink.stream.end() } catch (error) { /* 忽略 */ }
    }
  }, 'perf: 落盘句柄')

  // ---------- 3. 事件归因 ----------
  /**
   * 事件结构探针（2026-11-29 加）：只留**最近** 10 条 tool/call|tool/result 的关键字段，
   * 经 `/perf/diag` 暴露。用途是定位「事件计数在涨、但 toolTotal 不涨」这类配对失败 ——
   * 换宿主版本时它就是第一现场，所以定位完也留着。
   *
   * ⚠️ 2026-12-01 修正（P1-5）：这里原来是 `if (eventProbe.length < 10) push`，
   * 满 10 条之后再也不写、也从不 shift —— 于是 diag 里的「最近 10 条」永远是插件**加载时**
   * 的头 10 条（实测一直是早期的 seq 639~699）。对一个"第一现场"探针来说这等于失效：
   * 出事那一刻的事件永远进不来。改成真正的环形：push 后超 10 就 shift。
   */
  const eventProbe = []
  const offEvent = ctx.on('session/event', (session, event) => {
    try {
      const id = session && typeof session.id === 'string' ? session.id : 'unknown'
      if (event && typeof event.type === 'string'
        && (event.type === 'tool/call' || event.type === 'tool/result')) {
        const d = event.data !== null && typeof event.data === 'object' ? event.data : null
        const src = d && d.message && d.message.source !== null && typeof d.message.source === 'object'
          ? d.message.source
          : null
        eventProbe.push({
          type: event.type,
          seq: event.seq,
          dataKeys: d === null ? null : Object.keys(d).slice(0, 8),
          callId: d !== null && typeof d.callId === 'string' ? d.callId : null,
          name: d !== null && typeof d.name === 'string' ? d.name : null,
          srcKind: src !== null && typeof src.kind === 'string' ? src.kind : null,
          srcCallId: src !== null && typeof src.callId === 'string' ? src.callId : null,
          pending: agg.pending.size,
          tools: agg.tools.size,
          total: agg.toolTotal,
        })
        if (eventProbe.length > 10) eventProbe.shift()
      }
      agg.onEvent(id, event)
    } catch (error) {
      console.error('[perf] 事件归因异常：' + String(error && error.message))
    }
  })
  ctx.effect(() => () => offEvent(), 'perf: session/event 订阅')

  // ---------- 4. 统一取数（UI / HTTP / tool 三处共用，避免三套口径）----------
  // ---------- 4a. 常驻引擎（插件加载即起、卸载即停）----------
  // 为什么常驻：一次性 spawn 每次要 2.7 秒（LHM 初始化），而 trace / 对比分析要反复取样。
  // 开销实测：25.9MB 内存；250ms 间隔时 5% 逻辑核，500ms 时约 2.5%，引擎自身扫描 1~16ms/轮。
  let residentEngine = null
  let residentOwned = false

  function engineAgeMs() {
    try {
      return Date.now() - fs.statSync(SNAPSHOT_FILE).mtimeMs
    } catch (error) {
      return -1
    }
  }

  /** 引擎启动失败退避（避免每 tick 反复 spawn 形成风暴）。 */
  let engineFailAt = 0
  let engineFailCount = 0

  /**
 * 首次运行：用 typeperf 探测本机的 GPU 显存计数器实例路径，写进 tmp\gpu-counter.txt。
 * 为什么需要它：计数器实例名里带 LUID（显卡在本机的标识），跨机器必然不同；
 * 而 PDH 的"展开实例名"函数在部分系统上不可用（实测有机器直接访问违规），
 * 所以用微软自己的 typeperf 做一次性探测（拿表头里的第一实例路径），之后引擎直接读文件。
 * 探测失败不写文件：引擎会退回通配符 -> 本机常见 LUID -> 显存读 0，其余指标不受影响。
 */
function ensureGpuCounterPath() {
  const file = path.join(TMP_DIR, 'gpu-counter.txt')
  try {
    if (fs.existsSync(file)) return
    fs.mkdirSync(TMP_DIR, { recursive: true })
    const out = execFileSync('typeperf', ['\\GPU Adapter Memory(*)\\Dedicated Usage', '-sc', '1'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = /\\GPU Adapter Memory\([^)]+\)\\Dedicated Usage/.exec(String(out))
    if (m !== null) {
      fs.writeFileSync(file, m[0], 'utf8')
      console.log('[perf] GPU 计数器已探测：' + m[0])
    } else {
      console.log('[perf] 未从 typeperf 输出解析到 GPU 计数器，显存将读 0')
    }
  } catch (error) {
    console.log('[perf] GPU 计数器探测跳过：' + String(error && error.message ? error.message : error))
  }
}

/**
 * 保证有一个引擎在写快照；返回 reused / spawned / backoff / failed:xxx。**永不 throw。**
 * @param {boolean} [force] true = 跳过"快照还新 / 实例还活着"这两条复用判定，直接拉新实例。
 *   资源回收路径必须 force：那时快照往往刚写过（age < 3s）、被杀掉的 child 也已置空，
 *   不 force 只会拿到 `reused` —— 引擎被杀掉却没有新的起来，下一 tick 又判回收，形成连环杀。
 */
  function ensureEngine(force) {
    // 退避：连续失败后按 3s / 12s / 27s… 递增，最长 60s 一次（force 也不跳退避，否则失败风暴）
    const now = Date.now()
    if (engineFailCount > 0 && now - engineFailAt < Math.min(60000, 3000 * engineFailCount * engineFailCount)) {
      return 'backoff'
    }
    if (force !== true) {
      const age = engineAgeMs()
      if (age >= 0 && age <= 3000) return 'reused'
      if (residentEngine !== null && residentEngine.exitCode === null) return 'reused'
    }
    try {
      fs.mkdirSync(ENGINE_DIR, { recursive: true })
      fs.mkdirSync(TMP_DIR, { recursive: true })
      if (!fs.existsSync(ENGINE_EXE)) {
        engineFailCount += 1
        engineFailAt = now
        console.error('[perf] 引擎不存在（已隔离，不影响宿主）：' + ENGINE_EXE)
        return 'failed:引擎不存在'
      }
      fs.writeFileSync(INTERVAL_FILE, String(cfg.engineIntervalMs), 'utf8')
      fs.writeFileSync(RESIDENT_FLAG, '', 'utf8')
      const child = spawn(ENGINE_EXE, [], { cwd: ENGINE_DIR, windowsHide: true })
      // ⚠️⚠️ 这个 error 监听是**保命线**：spawn 失败时 ChildProcess 会 emit 'error'，
      //   没有监听器 = 未捕获异常 = **整个宿主进程崩掉**。
      //   2026-11-27 真实事故：删掉旧引擎目录后，运行中的旧实例 spawn 失败，把 DSH 干倒了。
      child.on('error', (error) => {
        engineFailCount += 1
        engineFailAt = Date.now()
        if (residentEngine === child) residentEngine = null
        console.error('[perf] 引擎启动失败（已隔离，不影响宿主）：' + String(error && error.message ? error.message : error))
      })
      child.on('exit', () => { if (residentEngine === child) residentEngine = null })
      residentEngine = child
      residentOwned = true
      engineFailCount = 0
      return 'spawned'
    } catch (error) {
      engineFailCount += 1
      engineFailAt = now
      console.error('[perf] 引擎启动异常（已隔离，不影响宿主）：' + String(error && error.message ? error.message : error))
      return 'failed:' + String(error && error.message ? error.message : error)
    }
  }

  /**
   * 规整引擎报的 GPU 字段。
   * ⚠️ 引擎的 hw.gpu_util 是**整数百分比**（16 = 16%），不是 ×1000 定点 —— 别按温度那套除 1000。
   * hw.gpu_load 来自 HwBridge/LHM，这张卡上时有时无，且**会与 PDH 打架**（实测同刻 LHM 47% /
   * PDH 15% / typeperf 17%，PDH 才是官方口径）⇒ 以 gpu_util 为准写回 gpu_load（保持 ×1000 约定），
   * LHM 的原值留档到 gpu_load_lhm，两个字段不再互相矛盾。
   */
  function withGpuNormalize(hw) {
    const base = hw && typeof hw === 'object' ? hw : null
    if (base === null) return base
    const out = Object.assign({}, base)
    const util = Number(out.gpu_util)
    if (Number.isFinite(util) && util > 0) {
      out.gpu_load_pct = Math.round(util)
      out.gpu_load_src = 'pdh-3d-engine'
      if (Number(out.gpu_load) > 0) out.gpu_load_lhm = out.gpu_load
      out.gpu_load = Math.round(util * 1000)
    }
    /**
     * 功耗口径（2026-11-30 实测）：
     * CPU 功耗走 MSR/Ring0，普通权限读不到（cpu_pwr=0）；而 LHM 的 Total Power 只累加它
     * **读得到**的部件 —— 实测 4 个进程把 CPU 拉满，sys_pwr 空闲 62W / 满载 61~62W，差 0W。
     * 也就是说 sys_pwr 在不提权时**不含 CPU**，会明显偏小。必须显式告诉调用方，别让人当整机总功耗用。
     */
    const cpuW = Math.round((Number(out.cpu_pwr) || 0) / 1000)
    const gpuW = Math.round((Number(out.gpu_pwr) || 0) / 1000)
    const sysW = Math.round((Number(out.sys_pwr) || 0) / 1000)
    out.power = {
      cpuW,
      gpuW,
      sysW,
      /** false = sys_pwr 缺 CPU 部分（不提权时的常态） */
      complete: cpuW > 0,
      note: cpuW > 0
        ? 'sys_pwr 已含 CPU 部分'
        : 'CPU 功耗读不到（需管理员/Ring0）：sys_pwr 不含 CPU，满载与空闲同值，会明显偏小。做法：以管理员身份启动 DSH，引擎会继承它的令牌',
    }
    return out
  }


  /**
   * 引擎存活探测（P1-4，2026-12-01）。
   *
   * 为什么加：实测杀掉引擎之后 18.7 秒系统毫无反应 —— `perf_procs` 继续返回同一份旧快照，
   * 面板上的温度/GPU 一直显示最后一个值，没人会想到"是引擎挂了"。没有这一层，
   * 常驻采样这个功能在故障时是**静默说谎**。
   *
   * 判定本身在 `lib/engine-health.js` 的 `stepEngineHealth()`（纯函数，selftest 直接喂状态跑），
   * 这里只负责三件有副作用的事：打印、调 ensureEngine、记账。
   */
  let engineHealth = createEngineHealth()

  /** 引擎自身的资源占用（从它自己写的快照里找 perfcore.exe 那行），30 秒缓存，避免每 tick 解析两份 JSON。 */
  let engineSelfCache = { at: 0, value: null }
  function engineSelfMetrics() {
    const now = Date.now()
    if (now - engineSelfCache.at < 30000) return engineSelfCache.value
    engineSelfCache = { at: now, value: null }
    try {
      const j = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'))
      const list = Array.isArray(j.list) ? j.list : []
      const me = list.find((p) => String((p && p.name) || '').toLowerCase() === 'perfcore.exe')
      if (me !== undefined) {
        engineSelfCache.value = { wsMb: Math.round((Number(me.ws) || 0) / 1024), handles: Number(me.h) || 0 }
      }
    } catch (error) { /* 没有快照 */ }
    return engineSelfCache.value
  }

  function engineWatchdog() {
    const now = Date.now()
    const self = engineSelfMetrics() || {}
    const step = stepEngineHealth(engineHealth, {
      ageMs: engineAgeMs(),
      now,
      uptimeMs: now - startedAt,
      residentOwned,
      engineWsMb: self.wsMb,
      engineHandles: self.handles,
    })
    engineHealth = step.state
    if (step.action === 'recovered') {
      console.log('[perf] 引擎已恢复（中断 ' + step.outageSec + 's）')
      return
    }
    if (step.action === 'stale' && step.first === true) {
      console.warn('[perf] 引擎疑似已退出：' + step.reason
        + '（进程级/温度/GPU 会停在旧值；连续 ' + Math.round(ENGINE_RESTART_AFTER_MS / 1000) + 's 未恢复则尝试重启）')
      return
    }
    if (step.action === 'restart' || step.action === 'recycle') {
      const isRecycle = step.action === 'recycle'
      /**
       * 引擎"活着但不写快照"（卡死）是最常见的故障形态：进程还在、`exitCode === null`，
       * 于是 `ensureEngine()` 会一路返回 `reused` —— watchdog 每 30s 白转一次、永远不自愈。
       * 所以这里先杀掉自己的那个实例再拉；手动跑的实例（residentOwned=false）不会走到这个分支。
       * `recycle` 是同一个动作的另一个理由：引擎资源越线（见 lib/engine-health.js 的红线）。
       */
      if (residentEngine !== null && residentEngine.exitCode === null) {
        try { residentEngine.kill() } catch (error) { /* 忽略：杀不掉就走 spawn 失败路径 */ }
        residentEngine = null
      }
      // 策略与副作用的唯一接线点：applySpawnPolicy 内部决定 force / 清缓存 / 计数，三件事都可离线断言
      const applied = applySpawnPolicy(step.action, {
        resetSelfCache: () => { engineSelfCache = { at: 0, value: null } },
        spawn: (force) => ensureEngine(force),
        countRecycle: () => { engineHealth.recycleCount += 1 },
      })
      const r = applied.result
      // 只有真起来才算 restarts；reused/backoff 是"没动手"，失败才是失败 —— 三类别混在一起
      if (r === 'spawned') {
        engineHealth.restarts += 1
      } else if (r === 'reused') engineHealth.reusedSkips += 1
      else if (r === 'backoff') engineHealth.backoffSkips += 1
      else engineHealth.spawnFailures += 1
      console.warn('[perf] 引擎 watchdog ' + (isRecycle ? '回收（' + step.reason + '）' : '重启尝试') + ' → ' + r
        + '（成功 ' + engineHealth.restarts + ' / 回收 ' + engineHealth.recycleCount + ' / 失败 ' + engineHealth.spawnFailures
        + ' / 跳过 reused ' + engineHealth.reusedSkips + '·backoff ' + engineHealth.backoffSkips + '）')
    }
  }

  /**
   * WinRing0 服务清理（P0-4，2026-12-01）。
   *
   * 为什么要在退出时做：LHM 以管理员运行时会把 `perfcore.sys` 注册成内核服务（`R0perfcore`），
   * 进程退出**不会**自动卸载 —— 注册表里永远留一个僵尸服务项，用户以为没卸干净。
   * 只在本次会话确实起过引擎（residentOwned）时才清：没起过引擎，库根本没加载，
   * 同名服务不可能是本插件装的，不能去动别人的。
   */
  function cleanupWinRing0Once(why) {
    if (ring0Cleanup.attempted) return
    if (!residentOwned) return
    ring0Cleanup.attempted = true
    try {
      const r = cleanupWinRing0()
      ring0Cleanup.result = r
      const text = describeCleanup(r)
      if (text !== '') console.log('[perf] WinRing0 清理（' + why + '）：' + text)
    } catch (error) {
      ring0Cleanup.result = { error: String(error && error.message ? error.message : error) }
    }
  }
  /**
   * 兜底退出钩子：DSH 退出时 effect disposer 不一定跑。
   *
   * ⚠️ 必须做成"全局只挂一次"：插件热重载会重复执行本文件，每次都 `process.on('exit')`
   * 会累积监听器（超过 10 个 Node 就报警告），重载几次后退出时还会重复跑 sc。
   * 所以钩子只挂一次，具体实现挂在 globalThis 上，永远指向最新那份实例。
   */
  const EXIT_HOOK_FLAG = Symbol.for('dsh-perf.ring0.exitHook')
  const EXIT_CLEANUP_KEY = Symbol.for('dsh-perf.ring0.cleanup')
  globalThis[EXIT_CLEANUP_KEY] = () => cleanupWinRing0Once('宿主退出')
  if (globalThis[EXIT_HOOK_FLAG] !== true) {
    globalThis[EXIT_HOOK_FLAG] = true
    process.on('exit', () => {
      const fn = globalThis[EXIT_CLEANUP_KEY]
      if (typeof fn !== 'function') return
      try { fn() } catch (error) { /* 退出钩子不抛 */ }
    })
  }

  // 插件加载 1.5 秒后起引擎（避开 DSH 自己的启动高峰）
  ctx.effect(() => {
    const boot = setTimeout(() => {
      try { ensureGpuCounterPath() } catch (error) { /* 忽略 */ }
      try { ensureEngine() } catch (error) { /* 忽略 */ }
    }, 1500)
    return () => {
      clearTimeout(boot)
      if (residentOwned) {
        if (residentEngine !== null) {
          try { residentEngine.kill() } catch (error) { /* 忽略 */ }
        }
        try { fs.unlinkSync(RESIDENT_FLAG) } catch (error) { /* 忽略 */ }
        residentEngine = null
        // 先清 WinRing0 服务再放掉 residentOwned（cleanupWinRing0Once 用它判断"是不是我们起的引擎"）
        cleanupWinRing0Once('插件卸载')
        residentOwned = false
      }
    }
  }, 'perf: 常驻引擎（加载即起，卸载即停）')

  // ---------- 4b. 进程级（FLC 引擎产物）----------
  /**
   * 读 perfcore.exe 写下的进程级快照。
   * 这里是「单个进程粒度」的唯一入口：CPU / 工作集 / 私有字节 / 句柄 / 线程 / 父 PID。
   * 数据由 FLC 引擎直接问 Win32（toolhelp32 + psapi）得来，不是本进程自己估的。
   */
  async function procsSnapshot(args) {
    const a = args || {}
    const topN = a.topN > 0 ? a.topN : 15
    const by = a.by === 'mem' ? 'mem' : a.by === 'handles' ? 'handles' : 'cpu'
    let raw = ''
    let mtimeMs = 0
    let source = 'file'
    // 1) 有人手跑了常驻引擎（或上一次 spawn 刚落盘）就先吃文件，省 2.7 秒
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      if (Date.now() - st.mtimeMs <= PROCS_STALE_MS) {
        mtimeMs = st.mtimeMs
        raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8')
      }
    } catch (error) {
      // 没有文件：走 spawn
    }
    // 2) 文件太旧或不存在：确保常驻引擎在跑，等它落一版新数据；实在不行才 spawn 一次性
    if (raw === '') {
      source = 'resident'
      ensureEngine()
      const deadline = Date.now() + 9000
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300))
        if (engineAgeMs() >= 0 && engineAgeMs() <= 2000) {
          try {
            mtimeMs = fs.statSync(SNAPSHOT_FILE).mtimeMs
            raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8')
          } catch (error) { /* 再等一轮 */ }
          if (raw !== '') break
        }
      }
    }
    if (raw === '') {
      source = 'spawn'
      try {
        const t0 = Date.now()
        raw = await runEngineOnce()
        mtimeMs = Date.now()
        source = 'spawn:' + (Date.now() - t0) + 'ms'
      } catch (error) {
        return {
          ok: false,
          available: false,
          source,
          file: SNAPSHOT_FILE,
          error: String(error && error.message ? error.message : error),
          hint: '引擎跑不起来：确认 ' + ENGINE_EXE + ' 与同目录的 HwBridge.dll 都在（缺 dll 会在导入表阶段就失败）。',
        }
      }
    }
    let j = null
    try {
      j = JSON.parse(raw)
    } catch (error) {
      return { ok: false, available: false, file: SNAPSHOT_FILE, error: 'procs.json 解析失败：' + String(error && error.message) }
    }
    const ageMs = Math.max(0, Date.now() - mtimeMs)
    const list = Array.isArray(j.list) ? j.list : []
    // 顺手留一条历史：perf_leaks 靠它判任意进程的泄漏趋势（10 秒节流，开销可忽略）
    try { recordProcHist(list, Date.now()) } catch (error) { /* 历史记不上不能影响快照本身 */ }
    const totals = list.reduce((acc, p) => {
      acc.cpu += Number(p.cpu) || 0
      acc.ws += Number(p.ws) || 0
      acc.priv += Number(p.priv) || 0
      acc.handles += Number(p.h) || 0
      acc.threads += Number(p.th) || 0
      return acc
    }, { cpu: 0, ws: 0, priv: 0, handles: 0, threads: 0 })
    const key = by === 'mem' ? 'ws' : by === 'handles' ? 'h' : 'cpum'
    const sorted = list.slice().sort((x, y) => {
      const d = (Number(y[key]) || 0) - (Number(x[key]) || 0)
      return d !== 0 ? d : (Number(y.ws) || 0) - (Number(x.ws) || 0)
    })
    return {
      ok: true,
      available: true,
      source,
      file: SNAPSHOT_FILE,
      ageMs,
      stale: ageMs > PROCS_STALE_MS,
      by,
      count: list.length,
      engine: { ts: j.ts, wallMs: j.wall_ms, scanMs: j.scan_ms, round: j.round, selfPid: j.self_pid, selfCpu: j.self_cpu },
      /** 系统级（FLC 引擎直读 kernel32：GetSystemTimes / GlobalMemoryStatusEx / GetDiskFreeSpaceA） */
      sys: j.sys || null,
      /**
       * 硬件桥（HwBridge.dll = C# LibreHardwareMonitor 编成的原生 DLL，FLC 导入表直调）。
       * 全部 ×1000 定点：温度/功耗/频率/占用。CPU 温度·频率·功耗走 Ring0（需管理员），
       * 不提权时这三项为 0 而 GPU 与整机功耗仍有效；mask 的每一位标明该字段是否有值。
       */
      hw: withGpuNormalize(j.hw),
      totals,
      top: sorted.slice(0, topN).map((p) => ({
        pid: p.pid,
        ppid: p.ppid,
        name: p.name,
        cpu: p.cpu,
        /** 0.001% 单位：0.5% 不会被整数截断成 0 */
        cpuMilli: Number(p.cpum) || 0,
        wsKb: p.ws,
        privKb: p.priv,
        handles: p.h,
        threads: p.th,
      })),
    }
  }

  // ---------- 4c. 泄漏检测（P0-1/P0-2 的"看得见"那一半）----------
  /**
   * 进程级历史：每次 procs 快照留一条精简记录（10 秒节流、只留占用最大的 120 个进程、30 分钟）。
   *
   * 为什么不在 `agg.series` 里做：那里只有**宿主自己**的指标。而 2026-12-01 这次真正的泄漏
   * 发生在另一个进程（perfcore）身上 —— 只有把「每个进程的 工作集/句柄」连续记下来，
   * 才能对任意目标跑同一套斜率判定。这也是这次定位靠命令行手工量了半小时的原因。
   */
  const PROC_HIST_MIN_MS = 10000
  const PROC_HIST_MAX = 180
  const PROC_HIST_TOP = 120
  const procHist = []

  function recordProcHist(list, now) {
    const last = procHist.length > 0 ? procHist[procHist.length - 1] : null
    if (last !== null && now - last.ts < PROC_HIST_MIN_MS) return
    const rows = list.slice()
      .sort((x, y) => (Number(y.ws) || 0) - (Number(x.ws) || 0))
      .slice(0, PROC_HIST_TOP)
      .map((p) => ({
        pid: Number(p.pid) || 0,
        name: String(p.name || ''),
        wsMb: Math.round(((Number(p.ws) || 0) / 1024) * 10) / 10,
        handles: Number(p.h) || 0,
      }))
    procHist.push({ ts: now, rows })
    if (procHist.length > PROC_HIST_MAX) procHist.shift()
  }

  /** 把某目标的历史抽成 judgeLeak 要的序列：name 或 pid 都认。 */
  function histSeries(target) {
    const asPid = Number(target)
    const usePid = Number.isFinite(asPid) && asPid > 0
    const out = []
    for (const h of procHist) {
      const row = h.rows.find((r) => (usePid ? r.pid === asPid : r.name === target))
      if (row !== undefined) out.push({ ts: h.ts, rssMb: row.wsMb, handles: row.handles })
    }
    return out
  }

  /**
   * 泄漏报告：`target` 支持 `self`（宿主自身，走 agg.series）、进程名、pid。
   * 判定逻辑在 lib/leakdetect.js（斜率 + R² + 样本量三重条件），这里只负责取数与打包。
   */
  function leaksReport(args) {
    const a = args || {}
    const target = typeof a.target === 'string' && a.target !== ''
      ? a.target
      : (a.pid !== undefined && a.pid !== null && a.pid !== '' ? String(a.pid) : 'self')
    const opts = {
      minPoints: a.minPoints > 0 ? a.minPoints : LEAK_DEFAULTS.minPoints,
      minSpanSec: a.minSpanSec > 0 ? a.minSpanSec : LEAK_DEFAULTS.minSpanSec,
      rssMbPerMin: a.rssMbPerMin > 0 ? a.rssMbPerMin : LEAK_DEFAULTS.rssMbPerMin,
      handlesPerMin: a.handlesPerMin > 0 ? a.handlesPerMin : LEAK_DEFAULTS.handlesPerMin,
    }
    if (target === 'self') {
      const pts = agg.series.map((p) => ({ ts: p.ts, rssMb: p.rssMb, handles: p.handles }))
      const v = judgeLeak(pts, { ...opts, limitMb: 4096, limitHandles: 100000 })
      return { ok: true, target: 'self', source: 'series', points: pts.length, ...v }
    }
    const series = histSeries(target)
    const v = judgeLeak(series, { ...opts, limitMb: 6144, limitHandles: 20000 })
    return {
      ok: true,
      target,
      source: 'procHist',
      /** 历史里该目标出现过几次（10 秒一次）；少于 minPoints 判不了 */
      points: series.length,
      histWindowSec: procHist.length > 1 ? Math.round((procHist[procHist.length - 1].ts - procHist[0].ts) / 1000) : 0,
      ...v,
    }
  }

  // ---------- 4c-0. CPU 功耗可读性（恒定策略：以管理员启动 DSH）----------
  /**
   * 2026-11-30 按用户要求删除了「切换引擎」：
   * 权限在宿主进程上，把 perfcore 换成 perfcore-admin 并不会改变能不能读 MSR
   * （本机实测：宿主以管理员启动时，普通 perfcore 也能读到 cpu_temp / cpu_pwr）。
   * 所以恒定做法是「以管理员身份启动 DSH」，插件这边只如实报告读没读到。
   */
  function powerStatus() {
    let cpuW = 0
    let fresh = false
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      fresh = Date.now() - st.mtimeMs < 5000
      const j = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8"))
      const hw = j.hw !== null && typeof j.hw === "object" ? j.hw : null
      if (hw !== null) cpuW = Math.round((Number(hw.cpu_pwr) || 0) / 1000)
    } catch (error) { /* 没有快照 */ }
    const readable = fresh && cpuW > 0
    return {
      readable,
      cpuW,
      fresh,
      hint: readable
        ? "CPU 温度/功耗可读（" + cpuW + "W）"
        : "CPU 功耗读不到：以管理员身份启动 DSH 即可（本机实测自动提权不可行）",
    }
  }

  // ---------- 4c. 进程性能日志（trace）----------
  /**
   * 对指定进程做定时采样并落盘。
   *
   * 三件事都由这里自己办，**不需要用户手动启动任何程序**：
   *   ① 按需把 FLC 引擎切进常驻采样（写 interval.txt + watch.on，spawn perfcore.exe）
   *   ② 每 intervalMs 读一次 procs.json，抽出目标进程的行
   *   ③ 到点写出 CSV/JSONL，把引擎收回（只收自己起的那个）
   *
   * 为什么不用「反复 spawn 一次性模式」：那要 2.7s/次（LHM 初始化），
   * 采 10 秒只能拿到 3~4 个点，曲线没法看。常驻 + 250ms 才是有用的密度。
   */
  const activeEngines = new Set()
  ctx.effect(() => () => {
    for (const child of activeEngines) {
      try { child.kill() } catch (error) { /* 忽略 */ }
    }
    activeEngines.clear()
  }, 'perf: 收尾时杀掉本插件起的引擎')

  function readProcs() {
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      const raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8')
      return { raw, mtimeMs: st.mtimeMs }
    } catch (error) {
      return null
    }
  }


  /**
   * 读 `tmp\sample-interval-ms.txt` 里的**当前**采样间隔（也就是常驻引擎正在用的节奏）。
   * 读不到 / 内容坏了返回 null —— 调用方按 cfg.engineIntervalMs 兜底，
   * 因为那才是没有任何人干预时引擎该有的节奏。
   */
  function readIntervalMsFile() {
    try {
      const n = Number(String(fs.readFileSync(INTERVAL_FILE, 'utf8')).trim())
      return Number.isFinite(n) && n > 0 ? n : null
    } catch (error) {
      return null
    }
  }

  async function traceProcess(args) {
    const a = args || {}
    const match = String(a.match || '').trim()
    if (match === '') throw new Error('需要 match：进程名子串（如 "DeepSeek"）或纯数字 pid')
    const durationSec = Math.min(120, Math.max(2, Number(a.durationSec) || 10))
    const intervalMs = Math.min(2000, Math.max(100, Number(a.intervalMs) || 250))
    const format = a.format === 'jsonl' ? 'jsonl' : 'csv'

    fs.mkdirSync(LOGS_MANUAL_DIR, { recursive: true })

    // ✅ 互斥登记：把这批目标 pid 标成「正在被指定写入」，
    //    自动日志那一侧看到就会跳过（反过来它若已在自动记录，会立刻收尾让位）。
    const myTargets = new Set()
    {
      const s0 = readProcs()
      if (s0 !== null) {
        try {
          for (const p of pickTargets(JSON.parse(s0.raw).list || [], match)) myTargets.add(p.pid)
        } catch (error) { /* 忽略 */ }
      }
    }
    for (const pid of myTargets) manualTargets.add(pid)
    // 兜底：万一中途抛异常没走到注销，15 分钟后强制释放（不让自动日志永久停摆）
    const releaseTimer = setTimeout(() => {
      for (const pid of myTargets) manualTargets.delete(pid)
    }, 15 * 60 * 1000)
    if (typeof releaseTimer.unref === 'function') releaseTimer.unref()

    // ① 引擎：常驻维护，这里只保证它在跑（不再自己起/收，除非没有常驻）
    ensureEngine()
    if (engineAgeMs() < 0 || engineAgeMs() > 3000) {
      const warmDeadline = Date.now() + 12000
      while (Date.now() < warmDeadline) {
        await new Promise((r) => setTimeout(r, 300))
        if (engineAgeMs() >= 0 && engineAgeMs() <= 2000) break
      }
    }

    /**
     * ② 采样间隔的「借用 → 归还」（P0-5）。
     *
     * 为什么必须归还：`sample-interval-ms.txt` 是**常驻引擎**的节奏开关，不是这一次 trace 的私有参数。
     * 早期只想着"调小一点换密度"，跑完不写回 —— 结果一次 intervalMs=250 的 trace 把常驻采样
     * **永久**钉在 250ms（实测事故：事后得手工把文件改回 500），引擎自耗翻倍、快照密度全变。
     * 所以：进采样前先把旧值读出来，无论正常结束还是中途抛异常（筛不到进程、写盘失败、读到半个 JSON），
     * 都由 finally 写回；旧值文件本来不存在就写回 cfg.engineIntervalMs —— 那才是没人干预时的默认节奏。
     */
    const intervalBefore = readIntervalMsFile()
    let intervalBorrowed = false
    try {
      if (intervalMs < cfg.engineIntervalMs) {
        try {
          fs.writeFileSync(INTERVAL_FILE, String(intervalMs), 'utf8')
          intervalBorrowed = true
        } catch (error) {
          // 写不进去就按引擎现有节奏采（点数会少，但不是错误，别把整次 trace 搭进去）
        }
        if (intervalBorrowed) {
          // 引擎是下一轮才可能读到这个文件；先让出一点时间，别把开头几秒浪费在"读到同一个 ts"上
          await new Promise((r) => setTimeout(r, Math.min(1500, cfg.engineIntervalMs + 250)))
        }
      }
      return await traceCollect(a, match, durationSec, intervalMs, format)
    } finally {
      if (intervalBorrowed) {
        const back = intervalBefore !== null ? intervalBefore : cfg.engineIntervalMs
        try {
          fs.writeFileSync(INTERVAL_FILE, String(back), 'utf8')
        } catch (error) {
          // 还回去失败：噪音必须说出来，否则下一次 trace 会以为"引擎本来就是这么密"
          console.error('[perf] 采样间隔没写回，引擎节奏停在 ' + intervalMs + 'ms：'
            + String(error && error.message ? error.message : error))
        }
      }
      // 互斥登记同样要在异常路径上撤掉，否则自动日志对这些 pid 一直让位（15 分钟兜底太难过）
      clearTimeout(releaseTimer)
      for (const pid of myTargets) manualTargets.delete(pid)
    }
  }

  /**
   * trace 的「取样 → 分组 → 落盘」本体。
   * 单独拆出来的理由只有一个：借出去的采样间隔必须在 traceProcess 的 finally 里还，
   * 而 finally 只能罩住本函数**整个**调用（包括 6 秒筛不到目标的提前 return）。
   */
  async function traceCollect(a, match, durationSec, intervalMs, format) {
    // ③ 采样
    const samples = []
    /** 引擎 ts 的变化序列：用来算"引擎实际多久写一次"，而不是我们请求的间隔 */
    const ticks = []
    const t0 = Date.now()
    const stopAt = t0 + durationSec * 1000
    let lastTs = 0
    while (Date.now() < stopAt) {
      await new Promise((r) => setTimeout(r, intervalMs))
      const snap = readProcs()
      if (snap === null) continue
      let j = null
      try {
        j = JSON.parse(snap.raw)
      } catch (error) {
        continue // 引擎正在覆盖写，读到半个 JSON 是正常的
      }
      if (j.ts === lastTs) continue // 引擎还没刷新，别记重复点
      lastTs = j.ts
      ticks.push(j.ts)
      const hits = pickTargets(j.list || [], match)
      for (const h of hits) {
        samples.push({
          // 引擎的 j.ts 是 GetTickCount（开机毫秒），不是 Unix 时间；
          // 写进 CSV 前必须换成墙钟，否则 iso 列全是 1970。
          ts: Date.now(),
          engineTick: j.ts,
          wall: j.wall_ms,
          pid: h.pid,
          name: h.name,
          cpu: Number(h.cpu) || 0,
          wsKb: Number(h.ws) || 0,
          privKb: Number(h.priv) || 0,
          handles: Number(h.h) || 0,
          threads: Number(h.th) || 0,
        })
      }
      if (samples.length === 0 && Date.now() - t0 > 6000) break // 6 秒还没匹配到就别耗着
    }

    // ④ 引擎不收（常驻由插件生命周期管；用户 2026-11-27 定：反正不吃性能）
    //    互斥登记的撤销在 traceProcess 的 finally 里 —— 异常路径也要撤
    if (samples.length === 0) {
      return {
        ok: false,
        match,
        samples: 0,
        hint: '没采到样本：确认进程名子串写对了（大小写不敏感，取的是 exe 名如 "DeepSeek Harness.exe"），或者用 pid。',
      }
    }

    // ⑤ 按 pid 分组统计
    const byPid = new Map()
    for (const s of samples) {
      if (!byPid.has(s.pid)) byPid.set(s.pid, [])
      byPid.get(s.pid).push(s)
    }
    const stats = []
    for (const [pid, arr] of byPid) {
      const cpus = arr.map((s) => s.cpu).slice().sort((x, y) => x - y)
      let sum = 0
      for (const c of cpus) sum += c
      const wsFirst = arr[0].wsKb
      const wsLast = arr[arr.length - 1].wsKb
      stats.push({
        pid,
        name: arr[0].name,
        samples: arr.length,
        cpuMin: cpus[0],
        cpuAvg: round1(sum / cpus.length),
        cpuP95: round1(pctOf(cpus, 95)),
        cpuMax: cpus[cpus.length - 1],
        wsFirstKb: wsFirst,
        wsLastKb: wsLast,
        wsDeltaKb: wsLast - wsFirst,
        handlesFirst: arr[0].handles,
        handlesLast: arr[arr.length - 1].handles,
        handlesDelta: arr[arr.length - 1].handles - arr[0].handles,
        threadsLast: arr[arr.length - 1].threads,
      })
    }
    stats.sort((x, y) => y.cpuAvg - x.cpuAvg)

    // ⑥ 落盘
    // label = 实验名（"方案A / 8bit量化 / 冷启动" 之类），写进文件名与 meta 头，
    // 这样同一场景的不同方案天然排在一起，perf_compare 能按 label 前缀捞。
    const label = typeof a.label === 'string' && a.label.trim() !== '' ? a.label.trim().replace(/[^\w.一-龥\-]+/g, '_') : ''
    const base = stats[0].name.replace(/[^\w.\-]+/g, '_')
    /**
     * 路径沙箱（2026-12-01 安全验收）：trace 落盘与 compare 读盘都只许碰 tmp\logs-manual。
     * 原来 `out=E:\x.csv`、`files:["C:\\Windows\\win.ini"]` 都能用 —— 等于把一个 HTTP 端点的
     * 写路径和一个"文件是否可读"的探针交给了调用方，实测能把 ui\panel.html 覆成 CSV 垃圾。
     */
    const outName = typeof a.out === 'string' ? a.out.trim() : ''
    let file
    if (outName === '') {
      file = path.join(LOGS_MANUAL_DIR, (label !== '' ? label + '-' + fileStamp(Date.now()) : base + '-' + fileStamp(Date.now())) + '.' + format)
    } else {
      file = /[\\/:]/.test(outName) ? path.resolve(outName) : path.join(LOGS_MANUAL_DIR, outName)
      if (!insideLogsManual(file)) throw new Error('out 只能写到 ' + LOGS_MANUAL_DIR + ' 里（收到：' + outName + '）')
    }
    const lines = []
    const rangeText = new Date(t0).toISOString() + ' ~ ' + new Date(Date.now()).toISOString()
    if (format === 'csv') {
      if (label !== '') lines.push('# label=' + label)
      lines.push('# match=' + match)
      lines.push('# range=' + rangeText)
      lines.push('# interval_ms=' + intervalMs + ' samples=' + samples.length)
      lines.push('ts,iso,pid,name,cpu_pct,ws_kb,priv_kb,handles,threads')
      for (const s of samples) {
        lines.push([s.ts, new Date(s.ts).toISOString(), s.pid, s.name, s.cpu, s.wsKb, s.privKb, s.handles, s.threads].join(','))
      }
    } else {
      if (label !== '') lines.push(JSON.stringify({ meta: 'label', label }))
      lines.push(JSON.stringify({ meta: 'match', match }))
      lines.push(JSON.stringify({ meta: 'range', range: rangeText }))
      for (const s of samples) lines.push(JSON.stringify(s))
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    // 真实采样密度：按引擎 ts 的变化算（我们请求的 intervalMs 可能比引擎写得还密）
    let effectiveIntervalMs = null
    if (ticks.length >= 2) {
      const diffs = []
      for (let i = 1; i < ticks.length; i += 1) diffs.push(ticks[i] - ticks[i - 1])
      diffs.sort((x, y) => x - y)
      effectiveIntervalMs = diffs[Math.floor(diffs.length / 2)]
    }

    return {
      ok: true,
      match,
      label,
      durationSec,
      /** 请求的采样间隔 */
      intervalMs,
      /** 引擎实际多久写一次快照（null = 点数不够算不出） */
      effectiveIntervalMs,
      /** 引擎这一窗口里刷新了几次（拿它算点数上限最准） */
      engineWrites: ticks.length,
      format,
      file,
      sampleRows: samples.length,
      processCount: stats.length,
      stats,
      hint: effectiveIntervalMs !== null && effectiveIntervalMs > intervalMs
        ? '引擎每 ' + effectiveIntervalMs + 'ms 才写一次快照，请求的 ' + intervalMs
          + 'ms 比它密：重复读到的点已跳过（不会重复计数），要更密只能调引擎的 engineIntervalMs'
        : '采样密度与引擎一致',
    }
  }

  // ---------- 4d. 方案对比（读多份 trace 出并排表）----------
  /** 读一份 trace（CSV 或 JSONL），跳过 # 注释与表头。 */

  /** 单份 trace 的统计（与分析口径一致，供 compare 用）。 */

  /** files / labels → 实际文件路径（label 按「前缀 + 最近修改」捞）。 */
  /**
   * trace 文件是否落在 tmp\logs-manual 里（路径沙箱的唯一判定）。
   * 只有当目标就是该目录下的普通文件时才为真；`..` 穿越、绝对路径外逃、目录本身都算假。
   */
  function insideLogsManual(p) {
    let base = path.resolve(LOGS_MANUAL_DIR)
    try { base = fs.realpathSync(base) } catch (error) { /* 目录还没建：按解析路径比 */ }
    const target = path.resolve(String(p || ''))
    const rel = path.relative(base, target)
    return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)
  }

  function resolveTraceFiles(list) {
    const out = []
    for (const item of list) {
      const s = String(item || '')
      if (s === '') continue
      if (s.indexOf(':') > 0) {
        // 绝对路径：只接受 logs-manual 里的（原来直接 push，等于任意文件读取探针）
        if (insideLogsManual(s)) out.push(path.resolve(s))
        continue
      }
      const direct = LOGS_MANUAL_DIR + '\\' + s
      /**
       * 相对分支同样要过沙箱：`files: ["..\\..\\package.json"]` 拼出来的路径在目录之外，
       * 原来 `fs.existsSync(direct)` 一命中就直接 push —— 于是 `..\` 穿越能读同盘任意文件
       * （2026-12-01 复验实测：绝对路径已拦、相对路径仍能打开 E:\…\tmp\logs-manual\..\..\package.json）。
       */
      if (!insideLogsManual(direct)) continue
      if (fs.existsSync(direct)) { out.push(path.resolve(direct)); continue }
      let best = null
      let bestM = 0
      try {
        for (const f of fs.readdirSync(LOGS_MANUAL_DIR)) {
          if (f.indexOf(s) === 0) {
            const m = fs.statSync(LOGS_MANUAL_DIR + '\\' + f).mtimeMs
            if (m > bestM) { best = LOGS_MANUAL_DIR + '\\' + f; bestM = m }
          }
        }
      } catch (error) { /* logs-manual 目录还没有 */ }
      if (best !== null) out.push(best)
    }
    return out
  }

  /**
   * 按 pid 分组统计。
   * 为什么必须分组：同名进程常有多个实例（DeepSeek Harness 就有主/渲染/GPU/utility 四五个），
   * 混在一起算会让"内存首→末"横跨不同进程，得出 -26MB 这种假结论（实测踩过）。
   */

  async function compareTraces(args) {
    const a = args || {}
    const list = Array.isArray(a.files) && a.files.length ? a.files
      : (Array.isArray(a.labels) && a.labels.length ? a.labels
        : (Array.isArray(a.items) ? a.items : []))
    if (list.length < 2) throw new Error('需要至少两份 trace（files / labels 数组），才能对比')
    const files = resolveTraceFiles(list)
    if (files.length < 2) throw new Error('按给定的名字只找到 ' + files.length + ' 份 trace，检查 logs-manual 目录：' + LOGS_MANUAL_DIR)
    const items = []
    for (const f of files) {
      let rows = []
      try {
        rows = readTraceRows(fs.readFileSync(f, 'utf8'))
      } catch (error) {
        items.push({ file: f, error: String(error && error.message) })
        continue
      }
      const groups = summarizeGroups(rows)
      /**
       * 主实例的选择规则（2026-11-29 实测修正）：
       * 原来是「内存峰值最大」，但 A/B 对照关心的正是**谁在干活** ——
       * 实测出现过：忙等进程 CPU 100% 却因为工作集比同名的启动器小，被塞进 others，
       * 结果两份 trace 的 main 都是 0%，对比表看不出任何差异。
       * 改成 cpuMax 优先、内存次之。
       */
      const ranked = groups.slice().sort((x, y) => {
        const dc = (y.stat.cpuMax || 0) - (x.stat.cpuMax || 0)
        if (dc !== 0) return dc
        return (y.stat.wsMaxKb || 0) - (x.stat.wsMaxKb || 0)
      })
      items.push({
        file: f,
        label: f.split('\\').pop().replace(/\.(csv|jsonl)$/i, ''),
        processCount: groups.length,
        /** 主实例（CPU 峰值最大；并列时看内存）= 方案之间对齐比较的对象 */
        main: ranked.length > 0 ? ranked[0] : null,
        others: ranked.slice(1, 4),
        error: groups.length === 0 ? '没有有效数据行（全是 # 注释？）' : null,
      })
    }
    return { ok: true, dir: LOGS_MANUAL_DIR, count: items.length, items }
  }

  /**
   * DSH 全家桶（所有 "DeepSeek Harness.exe" 进程）的合计占用。
   *
   * 为什么必须单独算：`process.cpuUsage()` 只覆盖**当前这个 Node/Electron 主进程的主线程**，
   * 而桌面版 DSH 是 6 个进程（主进程 / 渲染进程 / GPU / utility…）。
   * 用户看任务管理器、或者感觉"机器发烫"时，关心的是这 6 个的合计 ——
   * 实测两者能差 50 倍以上（2026-11-29：主线程 3.1% vs 家族 171%）。
   *
   * 数据源是 FLC 引擎写的 process-snapshot.json（Win32 toolhelp32 直读），
   * 带 1 秒缓存：底栏 3 秒一次、页签 5 秒一次，不必每次都读盘解析。
   */
  let familyCache = { at: 0, value: null }
  function readFamily() {
    const now = Date.now()
    if (familyCache.value !== null && now - familyCache.at < 1000) return familyCache.value
    let out = null
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      const raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8')
      const j = JSON.parse(raw)
      const list = Array.isArray(j.list) ? j.list : []
      let cpum = 0
      let ws = 0
      let handles = 0
      let threads = 0
      let procs = 0
      let topPid = 0
      let topCpum = 0
      for (let i = 0; i < list.length; i += 1) {
        const p = list[i]
        if (!/deepseek harness/i.test(String(p.name || ''))) continue
        const cm = Number(p.cpum) || 0
        cpum += cm
        ws += Number(p.ws) || 0
        handles += Number(p.h) || 0
        threads += Number(p.th) || 0
        procs += 1
        if (cm > topCpum) { topCpum = cm; topPid = Number(p.pid) || 0 }
      }
      out = {
        procs,
        /** 逻辑核口径：100% = 1 条逻辑处理器跑满（与 perf_procs 的 cpu 列同单位） */
        cpuCorePct: Math.round((cpum / 1000) * 10) / 10,
        /** 全机口径：占全部逻辑核的百分比（与任务管理器「CPU」列同单位） */
        cpuHostPct: Math.round((cpum / 1000 / (os.cpus().length || 1)) * 10) / 10,
        wsMb: Math.round((ws / 1024) * 10) / 10,
        handles,
        threads,
        topPid,
        /** 快照新鲜度：用文件 mtime 算（引擎里那个 ts 不是 Unix 毫秒，直接减会得到几十年） */
        ageMs: Math.max(0, now - st.mtimeMs),
        /**
         * 功耗口径（与 hw.power 同源）：complete=false 时 sys_pwr 不含 CPU，别当整机总功耗。
         * 放在这里是为了让底栏（只读 snapshot）也能显示，而不用再拉一次 procs。
         */
        power: (() => {
          const hw = j.hw !== null && typeof j.hw === 'object' ? j.hw : null
          if (hw === null) return null
          const cpuW = Math.round((Number(hw.cpu_pwr) || 0) / 1000)
          return {
            cpuW,
            gpuW: Math.round((Number(hw.gpu_pwr) || 0) / 1000),
            sysW: Math.round((Number(hw.sys_pwr) || 0) / 1000),
            complete: cpuW > 0,
          }
        })(),
      }
    } catch (error) {
      out = null
    }
    familyCache = { at: now, value: out }
    return out
  }

  function snapshot(args) {
    const a = args || {}
    const snap = agg.snapshot({ topN: a.topN, slowN: a.slowN, turnWindow: a.turnWindow || cfg.turnWindow })
    return {
      version: VERSION,
      startedAt,
      startedAtText: stamp(startedAt),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      config: {
        tickMs: cfg.tickMs,
        retainSec: cfg.retainSec,
        slowToolMs: cfg.slowToolMs,
        /** 事件循环告警阈值（0 = 关）；诊断报告与前端要能看见当前生效值 */
        warnElP99Ms: cfg.warnElP99Ms,
        engineIntervalMs: cfg.engineIntervalMs,
        dir: cfg.dir === '' ? '(未落盘)' : cfg.dir,
      },
      /** 自动日志开关状态（不含文件数，那个只在 /perf/autolog 里数） */
      autoLog: autoLogSwitch({}),
      /** 最近告警（前端红点用，只给最近 3 条，别把快照撑大） */
      alerts: { count: alerts.length, latest: alerts.slice(-3).map((x) => ({ at: x.at, kind: x.kind, message: x.message })) },
      self: collector.selfReport(),
      /**
       * DSH 全家桶合计。⚠️ 注意与 `now.procCorePct` 的区别：
       *   now.procCorePct = 当前 Node/Electron 主进程的**主线程**（不是整进程，更不是全部 6 个进程）
       *   family          = 所有 "DeepSeek Harness.exe" 进程合计（Win32 直读）
       * 两者实测能差 50 倍以上，报数时必须说清是哪一个。
       */
      family: readFamily(),
      /** 提权采集状态（底栏那个按钮用；CPU 温度/功耗要靠它才有值） */
      /** CPU 功耗可读性（切换引擎已删除：权限在宿主，以管理员启动 DSH 即可） */
      power: powerStatus(),
      tickErrors,
      sinkError: sink.error,
      /** 当前句柄按类型（libuv 活动资源）；判读见 lib/handles.js 的对照表 */
      handlesByType: (agg.series.length > 0 && agg.series[agg.series.length - 1].handlesByType) || {},
      ...snap,
    }
  }

  /**
   * 句柄按类型报告：给「句柄在涨，涨的是哪一类」一个直接答案。
   *
   * 数据是 process.getActiveResourcesInfo()（libuv 活动资源），不是 Windows 内核对象 ——
   * 两者别混：这里涨说明**代码里有东西没关**（定时器 / socket / 文件请求 / 子进程），
   * 而 perfcore 那种 Mutant 泄漏属于内核对象层，外部进程要用 scripts/handle-probe.ps1 枚举。
   */
  function handlesReport(args) {
    const a = args || {}
    const windowSec = a.windowSec > 0 ? a.windowSec : 60
    const pts = agg.series
    if (pts.length === 0) {
      return { ok: true, verdict: 'insufficient', windowSec: 0, totalBefore: 0, totalAfter: 0, totalDelta: 0, rising: [], suspect: null, rows: [], note: '还没有采样点' }
    }
    const latest = pts[pts.length - 1]
    const cutoff = latest.ts - windowSec * 1000
    let base = pts[0]
    for (let i = pts.length - 1; i >= 0; i -= 1) {
      if (pts[i].ts <= cutoff) { base = pts[i]; break }
    }
    const v = judgeHandles(base.handlesByType, latest.handlesByType, {
      minDelta: a.minDelta > 0 ? a.minDelta : undefined,
      minShare: a.minShare > 0 ? a.minShare : undefined,
    })
    return {
      ok: true,
      windowSec: Math.max(0, Math.round((latest.ts - base.ts) / 1000)),
      handlesNow: Number(latest.handles) || v.totalAfter,
      ...v,
      note: v.suspect !== null
        ? '最可疑：' + v.suspect.type + ' 涨了 ' + v.suspect.delta + ' 个 —— ' + v.suspect.hint
        : '窗口内没有单类显著上涨（总数 ' + v.totalDelta + '）',
    }
  }

  function series(args) {    const a = args || {}
    const metric = typeof a.metric === 'string' ? a.metric : 'elP99'
    const windowSec = a.windowSec > 0 ? a.windowSec : 300
    const stepSec = a.stepSec > 0 ? a.stepSec : Math.max(1, Math.round(windowSec / 60))
    const mode = a.mode === 'max' ? 'max' : 'avg'
    const points = agg.seriesSlice(metric, windowSec, stepSec, mode)
    const values = points.map((p) => p.v)
    let max = 0
    let sum = 0
    for (let i = 0; i < values.length; i += 1) {
      if (values[i] > max) max = values[i]
      sum += values[i]
    }
    return {
      metric,
      windowSec,
      stepSec,
      mode,
      count: points.length,
      avg: values.length === 0 ? 0 : Math.round((sum / values.length) * 10) / 10,
      max: Math.round(max * 10) / 10,
      points,
    }
  }

  function turns(args) {
    const a = args || {}
    const n = a.n > 0 ? a.n : 20
    const snap = agg.snapshot({ turnWindow: n })
    return {
      count: snap.recentTurns.length,
      turns: snap.recentTurns,
      /** 进行中的轮次：等 turn/end 才出数太晚，这里给"已经花了多久" */
      open: snap.openTurns,
      openCount: snap.openTurns.length,
      note: snap.openTurns.length === 0 ? '当前没有进行中的轮次' : 'open 里的数字还在变，turn/end 之后才最终定稿',
    }
  }

  function slow(args) {
    const a = args || {}
    const minMs = a.minMs > 0 ? a.minMs : cfg.slowToolMs
    const n = a.n > 0 ? a.n : 20
    const list = agg.slow.filter((s) => s.ms >= minMs).slice(-n).reverse()
    return { minMs, count: list.length, slow: list }
  }

  function mark(args) {
    const a = args || {}
    const item = { ts: Date.now(), label: typeof a.label === 'string' && a.label !== '' ? a.label : '(无标签)' }
    marks.push(item)
    if (marks.length > 100) marks.shift()
    return { ok: true, mark: item, total: marks.length }
  }

  // ---------- 4e. 更新通道：实现提到模块顶层（scripts/check-update.mjs 要直接调用同一份代码）----------
  /**
   * 日志检索面：**自动日志 + 手动 trace**（P1-7）。
   *
   * 为什么必须合起来查：`tmp\logs-auto`（阈值触发）与 `tmp\logs-manual`（`perf_trace` 指定写入）
   * 是同一种 CSV、同样 9 列，区别只有"谁触发的"。以前只查 logs-auto，于是最常见的复盘问题
   * ——「那次手动 trace 里内存到底怎么涨的」—— 用 `perf_logs` 永远查不到，得自己去翻文件。
   * logstore.queryLogs 现在接受目录数组，按 mtime 全局排序后再截 maxFiles，混查不会丢新文件。
   */
  function queryLogsAll(args) {
    return queryLogs([LOGS_AUTO_DIR, LOGS_MANUAL_DIR], args || {})
  }

  // ---------- 4f. 端点防护：loopback 限定 + 写端点同源校验 ----------
  /**
   * 为什么必须有这一层（P0-3）：/perf/* 早期对任何请求无条件响应，于是一个外部网页只要写
   *   <img src="http://127.0.0.1:<port>/perf/reset">
   * 就能把统计清零；换成 /perf/autolog?on=true 会开始写盘，/perf/trace 会拉起引擎并持续写 CSV。
   * 这些端点本来只该给「本机的页面 / 本机的脚本 / agent 工具」用，所以两道闸：
   *   ① loopback：socket 远端必须是 127.0.0.1 / ::1（宿主若被人用 --host 0.0.0.0 暴露到局域网，这一层立刻生效）
   *   ② 写端点同源：Sec-Fetch-Site 自报 cross-site 直接拒；没有 Sec-Fetch-* 的老浏览器退回 Origin/Referer 与 Host 比对
   * 纯脚本（curl / diagnose.ps1 / agent 自己）不带 Sec-Fetch-*、也不带 Origin，按本机放行——这是刻意的，
   * 否则 README 里每条 curl 示例都要先拿 token。
   */
  /**
   * 拒绝记账：**只记固定枚举**，不把请求头原文拼进对象键。
   * 为什么（2026-12-01 验收）：原来键是 `'origin-mismatch:' + headerOriginHost(origin)`，
   * 也就是任意客户端都能用无限变化的 Origin/Referer 往 `httpGuard.denied` 里注水 ——
   * 内存无限涨、`/perf/diag` 响应体同步膨胀，而本插件恰好在查"内存涨没涨"，
   * 这种自伤会把人带偏。原文只留最近 5 条（环形），够定位就够。
   */
  function denyKind(reason) {
    const raw = String(reason || '')
    if (raw.startsWith('not-loopback')) return 'not-loopback'
    if (raw === 'write-guard:cross-site' || raw.endsWith(':cross-site')) return 'cross-site'
    if (raw.endsWith(':same-site')) return 'same-site'
    if (raw.indexOf('untrusted-host') >= 0) return 'untrusted-host'
    if (raw.indexOf('unexpected-fetch-site') >= 0) return 'fetch-site'
    if (raw.indexOf('origin-') >= 0) return 'origin'
    if (raw.indexOf('referer-') >= 0) return 'referer'
    return 'other'
  }

  function noteDenied(reason) {
    httpGuard.deniedTotal += 1
    const kind = denyKind(reason)
    httpGuard.denied[kind] = (httpGuard.denied[kind] || 0) + 1
    httpGuard.recent.push({ at: new Date().toISOString(), kind, reason: String(reason || '').slice(0, 120) })
    if (httpGuard.recent.length > 5) httpGuard.recent.shift()
  }

  // 判定函数本体在 lib/http-guard.js（纯函数，selftest 直接跑正例/负例）；
  // 这里只保留记账状态 httpGuard，供 /perf/diag 的 security 段读取。

  // ---------- 5. HTTP：POST /perf/<endpoint> ----------
  // 与 dsh-op-log 同一套 webServer 前缀路由写法（0.1.5-rc.3 起 connection.rpc 静默失效，别再用那条路）。
  // 回包同时支持两种消费者：
  //   · RPC 信封（浏览器半用）：{ type:'server-response', rpcId, result:{ok,value} }
  //   · 裸 JSON（curl / 脚本用）：请求体里没有 rpcId 时直接回 value
  ctx.inject(['webServer'], (webCtx) => {
    diag.services.webServer = true
    const handle = async (endpoint, args) => {
      switch (endpoint) {
        case 'snapshot': return { ok: true, value: snapshot(args) }
        case 'series': return { ok: true, value: series(args) }
        case 'turns': return { ok: true, value: turns(args) }
        case 'slow': return { ok: true, value: slow(args) }
        case 'marks': return { ok: true, value: { marks } }
        case 'mark': return { ok: true, value: mark(args) }
        case 'update': {
          const mode = args !== null && typeof args === 'object' && typeof args.mode === 'string' ? args.mode : 'check'
          if (mode === 'preview') {
            return { ok: true, value: await previewUpdate({ ...(args || {}), hostVersion: diag.host.version }) }
          }
          return { ok: true, value: await checkUpdate(args) }
        }
        case 'autolog': return { ok: true, value: autoLogSwitch({ ...(args || {}), withCount: true }) }
        case 'logs': return { ok: true, value: queryLogsAll(args) }
        case 'alerts': return { ok: true, value: { ok: true, count: alerts.length, list: alerts.slice(-((args || {}).limit || 50)) } }
        case 'procs': return { ok: true, value: await procsSnapshot(args) }
        case 'leaks': return { ok: true, value: leaksReport(args) }
        case 'handles': return { ok: true, value: handlesReport(args) }
        case 'trace': return { ok: true, value: await traceProcess(args) }
        case 'compare': return { ok: true, value: await compareTraces(args) }
        case 'diag': {
          const v = diagReport()
          const rep = writeDiagnoseReport(v)
          return { ok: true, value: { ...v, report: rep } }
        }
        case 'self': return { ok: true, value: { self: collector.selfReport(), sinkError: sink.error, tickErrors } }
        case 'reset': agg.reset(); return { ok: true, value: { ok: true, note: '统计已清零（采样序列保留）' } }
        case 'debug': return { ok: true, value: {
          version: VERSION,
          config: cfg,
          points: agg.series.length,
          tools: [...agg.tools.keys()],
          eventCounts: Object.fromEntries(agg.eventCounts),
        } }
        default: return { ok: false, error: { code: 'BAD_ENDPOINT', message: '未知端点：' + String(endpoint) + '（可用 snapshot/series/turns/slow/procs/trace/compare/marks/mark/logs/alerts/autolog/self/reset/debug/update/diag）' } }
      }
    }

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/perf',
      handler: async (req, res) => {
        const json = (status, body) => {
          const buf = Buffer.from(JSON.stringify(body), 'utf8')
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(buf.byteLength),
            'cache-control': 'no-store',
          })
          res.end(buf)
        }
        const sendHtml = (text) => {
          const buf = Buffer.from(text, 'utf8')
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': String(buf.byteLength),
            'cache-control': 'no-store',
            /**
             * 面板自身不写数据，但它加载后会自己调 `procs`（快照过期就 spawn 引擎）与 `diag`（写诊断报告）。
             * 被外部页面 iframe 嵌进来，等于替别人触发这两个副作用端点 —— 所以禁止被嵌、限制来源。
             * 脚本与样式是页面内联的，所以保留 'unsafe-inline'（这里防的是"谁嵌我"，不是"我执行什么"）。
             */
            'x-frame-options': 'DENY',
            'content-security-policy': "frame-ancestors 'none'; default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
          })
          res.end(buf)
        }
        const handleSafe = async (ep, a) => {
          try {
            return await handle(ep, a)
          } catch (error) {
            // 兜底：端点内部抛异常绝不能冒泡到 webServer（未处理的 rejection 会终止宿主）
            return { ok: false, error: { code: 'HANDLER_ERROR', message: String(error && error.message ? error.message : error) } }
          }
        }
        const url = new URL(req.url === undefined ? '/perf' : req.url, 'http://localhost')
        const endpoint = url.pathname.slice('/perf'.length).replace(/^\/+/, '')

        // 两道闸（实现在 lib/http-guard.js）：① 只服务本机 ② 写端点必须同源。
        const gate = guardRequest(req, endpoint)
        if (!gate.ok) {
          noteDenied(gate.reason)
          json(gate.status, {
            error: {
              code: gate.code,
              message: gate.code === 'NOT_LOOPBACK'
                ? '/perf/* 只接受 127.0.0.1 / ::1 的请求'
                : '写端点 ' + endpoint + ' 只接受同源请求（拒绝原因：' + gate.reason + '）。本机脚本用 GET/POST 均可；浏览器页面必须来自 /perf/panel 同源。',
            },
          })
          return
        }
        httpGuard.allowed += 1

        // GET/HEAD：自托管面板页 + 只读查询（浏览器 / curl 直接能用，不必写 POST 信封）
        if (req.method === 'GET' || req.method === 'HEAD') {
          if (endpoint === '' || endpoint === 'panel' || endpoint === 'ui') {
            const page = readPanelHtml()
            if (req.method === 'HEAD') {
              res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
              res.end()
              return
            }
            sendHtml(page)
            return
          }
          // 人看版：GET /perf/diag?format=text —— 纯文本，curl 直接可读（与 /perf/diag 同源）
          if (endpoint === 'diag' && url.searchParams.get('format') === 'text') {
            const text = reportLines(diagReport()).join('\n') + '\n'
            const buf = Buffer.from(text, 'utf8')
            res.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'content-length': String(buf.byteLength),
              'cache-control': 'no-store',
            })
            res.end(buf)
            return
          }
          const qargs = {}
          for (const [k, v] of url.searchParams.entries()) qargs[k] = coerceArg(v)
          const qr = await handleSafe(endpoint, qargs)
          if (req.method === 'HEAD') { res.writeHead(200); res.end(); return }
          json(200, qr.ok ? qr.value : { error: qr.error })
          return
        }

        if (req.method !== 'POST') { json(405, { error: 'GET 或 POST（POST body 里放 args）' }); return }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        } catch (error) {
          json(400, { error: 'body 不是 JSON' })
          return
        }
        const hasEnvelope = body !== null && typeof body === 'object' && typeof body.rpcId === 'string'
        const args = body !== null && typeof body === 'object'
          ? (hasEnvelope && body.payload && body.payload.args !== undefined ? body.payload.args : (body.args !== undefined ? body.args : body))
          : {}
        const result = await handleSafe(endpoint, args)
        if (hasEnvelope) json(200, { type: 'server-response', rpcId: body.rpcId, result })
        else json(200, result.ok ? result.value : { error: result.error })
      },
    }), 'perf: /perf rpc route')
    console.log('[perf] 数据通道已注册：GET|POST /perf/<snapshot|series|turns|slow|procs|trace|compare|logs|alerts|leaks|handles|update|diag>；前端页 /perf/panel（自托管）')
  })

  // ---------- 6. Agent 工具（结构化 + 中文摘要）----------
  ctx.inject(['tools'], (toolCtx) => {
    diag.services.tools = true
    /**
     * value → 中文摘要 的旁路表。
     * 为什么需要：工具的 execute 返回结构化 value（agent/外部脚本要机器可读），
     * 而给人看的摘要由 output.render 生成，两者是两次调用。
     * 用 WeakMap 把"刚算好的摘要"挂到同一个 value 对象上，render 直接取；
     * 框架若序列化后传副本过来，render 自动退回 JSON（可读性降级，不出错）。
     */
    const textOf = new WeakMap()

    const defs = [
      {
        name: 'perf_snapshot',
        description: '【何时用】用户说卡、慢、卡顿、内存涨、机器变吵，或要做性能相关任务前留基线时，先调它。读取 DSH 性能快照：进程 CPU（逻辑核/全机两种口径；逻辑核 100% = 1 个逻辑处理器跑满，本机 16 条上限 1600%）、RSS/堆内存、全机 CPU 与内存、事件循环延迟 p50/p99/max、句柄数、定时器漂移、工具耗时榜（含 p50/p90/p99/失败数）、最近若干轮的开销分解（wallMs = toolMs + modelMs）。排查卡顿、内存增长、哪个工具最贵时用它。⚠️口径：now.procCorePct 只是**本进程主线程**（一个线程）；判断「DSH 整体吃多少」必须看 family.cpuCorePct（全部 DeepSeek Harness.exe 进程合计，实测能差 50~70 倍）；全机忙不忙看 now.sysPct。',
        parameters: {
          type: 'object',
          properties: {
            topN: { type: 'number', description: '工具榜取前 N 个（默认 12）' },
            slowN: { type: 'number', description: '慢事件取最近 N 条（默认 10）' },
            turnWindow: { type: 'number', description: '最近轮次条数（默认 20）' },
          },
          required: [],
        },
        async execute(args) {
          const v = snapshot(args)
          const now = v.now || {}
          const lines = []
          lines.push('性能快照（' + v.startedAtText + ' 起，已运行 ' + v.uptimeSec + 's，采样 ' + v.seriesLen + ' 点）')
          if (now.ts) {
            lines.push('进程 CPU：' + now.procCorePct + '%（逻辑核口径，100%=1 逻辑处理器）/ 全机 ' + now.sysPct + '%；RSS ' + now.rssMb + 'MB，堆 ' + now.heapUsedMb + '/' + now.heapTotalMb + 'MB')
            lines.push('事件循环：p50 ' + now.elP50 + 'ms，p99 ' + now.elP99 + 'ms，峰值 ' + now.elMax + 'ms；句柄 ' + now.handles + '；定时器漂移 ' + now.driftMs + 'ms')
          } else {
            lines.push('还没有采样点（插件刚启动或 tick 被阻塞）')
          }
          lines.push('轮次累计 ' + v.turnTotal + ' 轮；工具调用 ' + v.toolTotal + ' 次（失败 ' + v.toolErrorTotal + '）')
          if (v.tools.length) {
            lines.push('工具耗时榜（按总耗时）：')
            for (const t of v.tools) {
              lines.push('- ' + t.name + '：' + t.count + ' 次，总计 ' + t.totalMs + 'ms，p50 ' + t.p50 + '/p90 ' + t.p90 + '/p99 ' + t.p99 + 'ms，最大 ' + t.max + 'ms' + (t.errors ? '，失败 ' + t.errors : ''))
            }
          }
          if (v.recentTurns.length) {
            lines.push('最近轮次开销分解：')
            for (const t of v.recentTurns.slice(-5)) {
              lines.push('- 会话' + t.session + (t.turn !== undefined ? ' 第' + t.turn + '轮' : '') + '：墙钟 ' + t.wallMs + 'ms = 工具 ' + t.toolMs + 'ms + 模型/等待 ' + t.modelMs + 'ms（' + t.toolCalls + ' 次调用）')
            }
          }
          lines.push('插件自身开销：每 tick p50 ' + v.self.p50Ms + 'ms / p99 ' + v.self.p99Ms + 'ms（间隔 ' + v.self.tickMs + 'ms）')
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_series',
        description: '【何时用】怀疑内存泄漏要看增长斜率、想对齐某次操作前后、要证明「改完确实好了」时用。取某个指标的时间序列（用于看趋势、对齐某次操作前后）。可选指标：procCorePct、procHostPct、sysPct、rssMb、heapUsedMb、elP50、elP99、elMax、handles、driftMs、selfMs。返回按 stepSec 聚合后的点。',
        parameters: {
          type: 'object',
          properties: {
            metric: { type: 'string', description: '指标名（默认 elP99）' },
            windowSec: { type: 'number', description: '回看窗口秒数（默认 300）' },
            stepSec: { type: 'number', description: '聚合步长秒（默认窗口/60）' },
            mode: { type: 'string', enum: ['max', 'avg'], description: '聚合方式：max 保峰 / avg 平滑（默认 avg）' },
          },
          required: [],
        },
        async execute(args) {
          const v = series(args)
          const head = v.metric + ' 近 ' + v.windowSec + 's（步长 ' + v.stepSec + 's，' + v.mode + '）'
          const lines = [head, '点数 ' + v.count + '，均值 ' + v.avg + '，峰值 ' + v.max]
          if (v.points.length) {
            const tail = v.points.slice(-12)
            lines.push('最近 ' + tail.length + ' 点：' + tail.map((p) => p.v).join(' → '))
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_slow',
        description: '【何时用】某个工具老超时或失败、一轮莫名很慢、想知道「到底卡在哪一步」时用。列出超过阈值的慢工具调用（默认 800ms），带会话后 8 位、轮次、步序号，用于定位具体是哪次调用拖慢的。',
        parameters: {
          type: 'object',
          properties: {
            minMs: { type: 'number', description: '阈值毫秒（默认取配置 slowToolMs）' },
            n: { type: 'number', description: '返回最近 N 条（默认 20）' },
          },
          required: [],
        },
        async execute(args) {
          const v = slow(args)
          const lines = ['慢工具 ≥' + v.minMs + 'ms：' + v.count + ' 条']
          for (const s of v.slow) {
            lines.push('- ' + stamp(s.at) + ' ' + s.tool + ' ' + s.ms + 'ms' + (s.ok ? '' : '（失败）') +
              ' 会话' + String(s.sessionId).slice(-8) + (s.turn !== undefined ? ' 第' + s.turn + '轮' : '') + (s.step !== undefined ? ' 第' + s.step + '步' : ''))
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_turns',
        description: '【何时用】用户问「你怎么这么慢」，或要判断慢在模型还是工具时用。列出最近若干轮的开销分解：墙钟 wallMs = 工具 toolMs + 模型/等待 modelMs，并给出该轮最贵的几个工具。用来判断一轮慢是工具慢还是模型慢。',
        parameters: {
          type: 'object',
          properties: { n: { type: 'number', description: '条数（默认 20）' } },
          required: [],
        },
        async execute(args) {
          const v = turns(args)
          const lines = ['最近 ' + v.count + ' 轮：']
          for (const t of v.turns) {
            const top = Object.entries(t.toolTop || {}).sort((a, b) => b[1] - a[1]).slice(0, 3)
              .map(([k, ms]) => k + ' ' + ms + 'ms').join('、')
            lines.push('- 会话' + t.session + (t.turn !== undefined ? ' 第' + t.turn + '轮' : '') + '：墙钟 ' + t.wallMs + 'ms（工具 ' + t.toolMs + ' / 模型 ' + t.modelMs + '）' + (top ? '；最贵：' + top : ''))
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_procs',
        description: '【何时用】要查「谁在吃 CPU/内存/句柄」、机器变吵、风扇起飞、有进程僵尸占内存时用（比手写 Get-Process 更全，含父 PID 与全机口径）。读**进程级**快照：由 FLINT_CHAN 写的 perfcore.exe 引擎直接问 Win32（toolhelp32 + psapi）拿到每个进程的 CPU%（逻辑核口径：100% = 1 个逻辑处理器跑满，多线程可叠加，上限 = 逻辑处理器数 × 100%）、工作集 KB、私有字节 KB、句柄数、线程数、父 PID，另附全机合计与按核数折算的全机占用。可按 cpu / mem / handles 排序取前 N。排查"哪个进程在吃资源"时用它，比 perf_snapshot 的进程内视图更细。**会按需自动启动本机 FLC 引擎（用户不用手动跑任何程序、不弹 UAC），约 2.8s 出数；引擎已在跑时直接读它的文件。**',
        parameters: {
          type: 'object',
          properties: {
            topN: { type: 'number', description: '取前 N 个进程（默认 15）' },
            by: { type: 'string', enum: ['cpu', 'mem', 'handles'], description: '排序依据（默认 cpu）' },
          },
          required: [],
        },
        async execute(args) {
          const v = await procsSnapshot(args)
          if (!v.available) {
            return { value: v, content: [{ type: 'text', text: '进程级数据不可用：' + v.error + '\n' + (v.hint || '') }] }
          }
          const lines = []
          lines.push('进程级快照（引擎第 ' + v.engine.round + ' 轮，扫描耗时 ' + v.engine.scanMs + 'ms，数据年龄 ' + Math.round(v.ageMs) + 'ms' + (v.stale ? '，⚠ 偏旧' : '') + '）')
          if (v.sys) {
            lines.push('全机：CPU ' + v.sys.cpu + '%（' + v.sys.cores + ' 核）｜内存 ' + v.sys.mem_load + '%（可用 ' + v.sys.mem_avail_mb + ' / ' + v.sys.mem_total_mb + 'MB）｜C: 可用 ' + v.sys.disk_c_free_mb + ' / ' + v.sys.disk_c_total_mb + 'MB')
          }
          lines.push('进程 ' + v.count + ' 个｜合计 CPU ' + v.totals.cpu + '%（多核相加）｜工作集 ' + Math.round(v.totals.ws / 1024) + 'MB｜私有 ' + Math.round(v.totals.priv / 1024) + 'MB｜句柄 ' + v.totals.handles)
          lines.push('按 ' + v.by + ' 排序前 ' + v.top.length + '：')
          for (const p of v.top) {
            lines.push('- ' + p.name + '（pid ' + p.pid + '，父 ' + p.ppid + '）：CPU ' + p.cpu + '%，工作集 ' + Math.round(p.wsKb / 1024) + 'MB，私有 ' + Math.round(p.privKb / 1024) + 'MB，句柄 ' + p.handles + '，线程 ' + p.threads)
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_trace',
        description: '【何时用】要盯住一个进程看一段时间（如 DSH 本体、渲染器、转码器）、做方案 A/B 对照、留证据时用。对指定进程做定时采样并**写出性能日志文件**（CSV / JSONL），返回每个匹配进程的 CPU（min/avg/p95/max）、工作集首尾与增量、句柄变化、线程数。本工具会**自动启动**本机 FLC 采样引擎（无需用户手动跑任何程序、不弹 UAC），采样结束自动把引擎收掉；引擎已在跑则直接复用。match 给进程名子串（大小写不敏感，如 "DeepSeek" / "chrome"）或纯数字 pid。',
        parameters: {
          type: 'object',
          properties: {
            match: { type: 'string', description: '进程名子串或纯数字 pid（必填）' },
            durationSec: { type: 'number', description: '采样时长秒（默认 10，范围 2~120）' },
            intervalMs: { type: 'number', description: '采样间隔毫秒（默认 250，范围 100~2000）' },
            format: { type: 'string', enum: ['csv', 'jsonl'], description: '输出格式（默认 csv）' },
            out: { type: 'string', description: '输出文件名（相对 logs-manual 目录）或绝对路径；不填自动按 label/进程名-时间戳' },
            label: { type: 'string', description: '实验名（如「方案A-8bit」「方案B-fp16」「冷启动」）。会写进文件名前缀与 meta 头，供 perf_compare 按前缀捞。' },
          },
          required: ['match'],
        },
        async execute(args) {
          const v = await traceProcess(args)
          if (!v.ok) {
            return { value: v, content: [{ type: 'text', text: '采样失败：' + (v.hint || '未知原因') }] }
          }
          const lines = []
          lines.push('已写出性能日志：' + v.file)
          lines.push('采样 ' + v.durationSec + 's @' + v.intervalMs + 'ms，命中 ' + v.processCount + ' 个进程，共 ' + v.sampleRows + ' 行数据')
          const shown = v.stats.slice(0, 6)
          for (const s of shown) {
            lines.push('- ' + s.name + '（pid ' + s.pid + '，' + s.samples + ' 点）：CPU 均 ' + s.cpuAvg + '% / p95 ' + s.cpuP95 + '% / 峰 ' + s.cpuMax
              + '%；工作集 ' + Math.round(s.wsFirstKb / 1024) + '→' + Math.round(s.wsLastKb / 1024) + 'MB（Δ' + Math.round(s.wsDeltaKb / 1024)
              + 'MB）；句柄 Δ' + s.handlesDelta + '；线程 ' + s.threadsLast)
          }
          if (v.stats.length > shown.length) lines.push('（另有 ' + (v.stats.length - shown.length) + ' 个进程未列出，见 CSV）')
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_compare',
        description: '【何时用】改完方案要证明「比原来省」、在两个实现里选一个时用（配合 perf_trace 的 label）。把**同一场景不同方案**的两份（或多份）trace 日志并排对比：每份的采样数、时长、CPU（min/avg/p50/p95/max）、工作集首尾与峰值、句柄变化，并算出相对第一份的差值。配合 perf_trace 的 label 使用：先 `perf_trace {match:"python", label:"方案A-8bit"}` 跑完方案 A，再跑方案 B，最后 `perf_compare {labels:["方案A","方案B"]}`（按文件名前缀取最近一份）。',
        parameters: {
          type: 'object',
          properties: {
            labels: { type: 'array', items: { type: 'string' }, description: '按文件名前缀匹配（取每份最近的）' },
            files: { type: 'array', items: { type: 'string' }, description: '直接给文件名或绝对路径（优先于 labels）' },
          },
          required: [],
        },
        async execute(args) {
          const v = await compareTraces(args)
          const lines = []
          lines.push('对比 ' + v.count + ' 份 trace（目录 ' + v.dir + '）—— 每份按 pid 分组，只拿**主实例**（内存峰值最大）对齐比较')
          const base = v.items[0] && v.items[0].main ? v.items[0].main.stat : null
          for (const it of v.items) {
            if (!it.main || !it.main.stat) {
              lines.push('- ' + it.label + '：' + (it.error || '无数据'))
              continue
            }
            const s = it.main.stat
            let delta = ''
            if (base !== null && s !== base) {
              const dAvg = round1(s.cpuAvg - base.cpuAvg)
              const dP95 = round1(s.cpuP95 - base.cpuP95)
              const dMem = Math.round((s.wsDeltaKb - base.wsDeltaKb) / 1024)
              const dPeak = Math.round((s.wsMaxKb - base.wsMaxKb) / 1024)
              delta = ' ← 相对第一份：CPU均 ' + (dAvg >= 0 ? '+' : '') + dAvg + 'pp，p95 ' + (dP95 >= 0 ? '+' : '') + dP95
                + 'pp，内存增量 ' + (dMem >= 0 ? '+' : '') + dMem + 'MB，内存峰 ' + (dPeak >= 0 ? '+' : '') + dPeak + 'MB'
            }
            lines.push('- ' + it.label + '｜主实例 ' + it.main.name + '（pid ' + it.main.pid + '，' + it.processCount + ' 个同名进程）')
            lines.push('    ' + s.samples + ' 点 / ' + Math.round(s.durMs / 1000) + 's｜CPU 均 ' + s.cpuAvg + '% p95 ' + s.cpuP95 + '% 峰 ' + s.cpuMax
              + '%｜内存 ' + Math.round(s.wsFirstKb / 1024) + '→' + Math.round(s.wsLastKb / 1024) + 'MB（Δ' + Math.round(s.wsDeltaKb / 1024)
              + '，峰 ' + Math.round(s.wsMaxKb / 1024) + '）｜句柄 Δ' + s.handlesDelta + delta)
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_mark',
        description: '【何时用】开始做一件可能很贵的事（渲染/编译/批量导入）之前打一个点，事后用 perf_series 看前后差异。在当前性能曲线上打一个时间标记（如「开始渲染」「导入素材」），之后用 perf_series 对照标记前后的曲线变化。',
        parameters: {
          type: 'object',
          properties: { label: { type: 'string', description: '标记名' } },
          required: ['label'],
        },
        async execute(args) {
          const v = mark(args)
          return { value: v, content: [{ type: 'text', text: '已打标记「' + v.mark.label + '」于 ' + stamp(v.mark.ts) + '（当前共 ' + v.total + ' 个）' }] }
        },
      },
      {
        name: 'perf_reset',
        description: '【何时用】实验前清场（「从现在开始量这段操作」）时用。把工具/轮次统计清零（采样序列保留）。用于「从现在开始量这段操作」的实验前清场。',
        parameters: { type: 'object', properties: {}, required: [] },
        async execute() {
          agg.reset()
          return { value: { ok: true }, content: [{ type: 'text', text: '统计已清零，采样序列保留（标记也保留）' }] }
        },
      },
      {
        name: 'perf_logs',
        description: '【何时用】要查「某个时间段到底谁在吃资源」、复盘某次卡顿/渲染/编译/安装期间的进程表现时用。按时间窗检索本地 CSV（tmp/logs-auto 自动日志 + tmp/logs-manual 手动 trace，两者同格式，一起查并合并排序；同一天同一进程一个文件、每行带 ts/iso），返回按 pid 聚合的 cpu 均值/p95/峰值、工作集首末与增长、样本数与覆盖文件数，再附时间窗内的原始行。比 grep 几千个 csv 快得多，也不用 agent 自己算时间戳。since/until 接受 ISO 时间或相对量（-30m / -2h / -90s），不给 since 就默认最近 1 小时。',
        parameters: {
          type: 'object',
          properties: {
            since: { type: 'string', description: '起点：ISO（2026-11-28T05:00:00）或相对量 -30m / -2h / -90s（默认 -1h）' },
            until: { type: 'string', description: '终点：ISO 或相对量（默认现在）' },
            pid: { type: 'number', description: '只看某个 pid' },
            name: { type: 'string', description: '进程名子串（大小写不敏感）' },
            minCpu: { type: 'number', description: '只要 cpu ≥ 该值的行（逻辑核口径，100 = 1 条逻辑处理器）' },
            limit: { type: 'number', description: '返回原始行上限（默认 200，最大 20000）' },
            maxFiles: { type: 'number', description: '最多扫多少个文件（默认 400，按最近写入优先）' },
          },
          required: [],
        },
        async execute(args) {
          const a = args || {}
          const r = queryLogsAll(a)
          if (!r.ok) throw new Error(r.error)
          const lines = []
          lines.push('时间窗：' + r.window.sinceText + ' ~ ' + r.window.untilText)
          lines.push('目录：' + r.dir + '（共 ' + r.files + ' 个文件，扫了最近 ' + r.scanned
            + ' 个' + (r.truncatedScan ? '，已截断' : '') + '）')
          lines.push('匹配：' + r.matchedRows + ' 行 / ' + r.groupCount + ' 个进程')
          if (r.groups.length > 0) {
            lines.push('')
            lines.push('pid | 进程 | 样本 | cpu均值 | p95 | 峰值 | 工作集(MB) 首→末 | 文件数')
            for (const g of r.groups.slice(0, 15)) {
              lines.push([
                g.pid, g.name, g.samples, g.cpuAvg + '%', g.cpuP95 + '%', g.cpuMax + '%',
                Math.round(g.wsFirstKb / 1024) + '→' + Math.round(g.wsLastKb / 1024)
                  + (g.wsDeltaKb === 0 ? '' : (g.wsDeltaKb > 0 ? ' (+' : ' (') + Math.round(g.wsDeltaKb / 1024) + ')'),
                g.files,
              ].join(' | '))
            }
            if (r.groups.length > 15) lines.push('… 还有 ' + (r.groups.length - 15) + ' 个进程（看 groups 字段）')
          }
          if (r.rows.length > 0) {
            lines.push('')
            lines.push('原始行（' + r.rows.length + (r.rowsTruncated ? ' / 共 ' + r.matchedRows : '') + '，取最后 30 条）：')
            for (const row of r.rows.slice(-30)) {
              lines.push(new Date(row.ts).toISOString().slice(11, 23) + ' pid' + row.pid + ' ' + row.name
                + ' cpu' + row.cpu + '% ws' + Math.round(row.wsKb / 1024) + 'MB h' + row.handles)
            }
          }
          return { value: r, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_alerts',
        description: '【何时用】要确认「有没有出过告警」（日志文件超过阈值、事件循环 p99 超阈值）、或定时巡检时用。读插件自己记的告警（内存环 + tmp/alerts.jsonl），可选按时间过滤或清空。告警只报警、不停止书写——看到告警说明该清日志或调阈值，采样本身没停。',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: '返回最近 N 条（默认 20）' },
            since: { type: 'string', description: '只看这个时间之后的告警（ISO 或 -2h）' },
            clear: { type: 'boolean', description: '清空内存告警并清空 alerts.jsonl（默认 false）' },
          },
          required: [],
        },
        async execute(args) {
          const a = args || {}
          if (a.clear === true) {
            alerts.length = 0
            alertLastAt.clear()
            try { fs.writeFileSync(ALERTS_FILE, '', 'utf8') } catch (error) { /* 忽略 */ }
            try { fs.unlinkSync(ALERT_PENDING_FILE) } catch (error) { /* 本来就没有 */ }
          }
          const since = a.since !== undefined ? parseTime(a.since, Date.now()) : null
          const limit = Math.max(1, Math.min(200, Number(a.limit) || 20))
          const list = alerts.filter((x) => since === null || x.ts >= since).slice(-limit).reverse()
          const st = scanStats(LOGS_AUTO_DIR)
          const lines = []
          lines.push('自动日志目录：' + st.files + ' 个文件 / ' + Math.round(st.bytes / 1024 / 1024 * 10) / 10 + ' MB'
            + (st.biggest !== null ? '（最大 ' + st.biggest.name + ' ' + Math.round(st.biggest.bytes / 1024) + 'KB）' : ''))
          lines.push('告警总数（内存环）：' + alerts.length + (a.clear === true ? '（已清空）' : ''))
          if (list.length === 0) {
            lines.push('没有告警 ✅')
          } else {
            lines.push('')
            for (const x of list) lines.push(x.at + ' [' + x.kind + '] ' + x.message)
          }
          return { value: { ok: true, count: alerts.length, list, stats: st }, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_leaks',
        description: '【何时用】怀疑某个进程内存或句柄在涨（"跑一晚上就占 1GB""句柄好几万"）、要证明"改完确实不漏了"、或排查本插件自己的自耗增长时用。对目标做最小二乘拟合：给斜率（MB/分钟、个/分钟）、拟合可信度 R²、以及按当前速率到达阈值的预计时间。目标可以是 self（宿主自身，取进程内采样序列）、进程名（如 perfcore、DeepSeek Harness.exe）或 pid。判定要斜率与 R² 同时达标，且样本 ≥6 点 / ≥2 分钟，避免把锯齿或一次抖动当成泄漏。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'self（默认，宿主自身）｜进程名（大小写敏感，如 perfcore.exe）｜pid 数字' },
            minPoints: { type: 'number', description: '至少要几个采样点（默认 6）' },
            minSpanSec: { type: 'number', description: '采样跨度至少多少秒（默认 120）' },
            rssMbPerMin: { type: 'number', description: '内存斜率阈值 MB/分钟（默认 1.0）' },
            handlesPerMin: { type: 'number', description: '句柄斜率阈值 个/分钟（默认 30）' },
          },
          required: [],
        },
        execute(args) {
          const v = leaksReport(args)
          const lines = []
          const label = v.target === 'self' ? '宿主自身' : String(v.target)
          lines.push('泄漏判定：' + label + '（' + v.source + '，' + v.points + ' 点' + (v.spanSec ? ' / ' + v.spanSec + 's' : '') + '）')
          const verdictText = v.verdict === 'leaking' ? '⚠ 判定为泄漏'
            : v.verdict === 'suspicious' ? '⚠ 有上升趋势但不稳'
              : v.verdict === 'stable' ? '稳定 ✅' : '样本不足（先把 perf_procs 多打几次，或等宿主跑两分钟）'
          lines.push('结论：' + verdictText)
          if (v.points > 0) {
            lines.push('内存：' + v.rssSlopePerMin + ' MB/分钟（R²=' + v.rssR2 + '，区间内共 ' + v.rssDeltaMb + ' MB）'
              + (v.etaRssMin !== null ? '，按此速率约 ' + v.etaRssMin + ' 分钟到 4GB' : ''))
            lines.push('句柄：' + v.handlesSlopePerMin + ' 个/分钟（R²=' + v.handlesR2 + '，区间内共 ' + v.handlesDelta + ' 个）'
              + (v.etaHandlesMin !== null ? '，按此速率约 ' + v.etaHandlesMin + ' 分钟到 2 万' : ''))
          }
          for (const r of v.reasons) lines.push('- ' + r)
          if (v.verdict === 'leaking') {
            lines.push('下一步：用 perf_series 看 R 曲线找拐点；进程级还要看 perf_procs 的 ws/h 变化；句柄类泄漏可用 scripts/handle-probe.ps1 按类型分（File/Mutant/Event…）。')
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
      {
        name: 'perf_handles',
        description: '【何时用】`perf_leaks` 判出句柄在涨之后，用它回答「涨的是哪一类」——只有类型才能指向具体没关的东西。按 Node/libuv 活动资源类型给窗口内差值与占比：Timeout 涨 = 有 setTimeout/setInterval 没 clear；ProcessWrap 涨 = spawn 出来的子进程没退出（最容易被漏掉的一种）；TCPWrap/TCPSocketWrap/TCPServerWrap 涨 = 连接或监听没 destroy/close；FSReqCallback/FileHandle 涨 = 文件句柄没关；Immediate/TickObject 持续堆积 = 微任务在打转；MessagePort 涨 = worker 或子进程通信端口没关。⚠️ 口径：它统计的是**本进程 Node 侧**的活动资源，不是 Windows 内核对象（Mutant/File 那一层属于外部进程，要用 scripts/handle-probe.ps1 枚举 NtQuerySystemInformation 才能切开）。所以「Node 侧没涨但内核句柄在涨」本身就是一条有价值的结论：说明泄漏在 C++ 扩展/原生库，不在 JS。',
        parameters: {
          type: 'object',
          properties: {
            windowSec: { type: 'number', description: '对比窗口秒数（默认 60；至少要有两个采样点）' },
            minDelta: { type: 'number', description: '单类涨多少个才算可疑（默认 5）' },
            minShare: { type: 'number', description: '该类型占本窗口总增量的比例阈值（默认 0.3）' },
          },
          required: [],
        },
        execute(args) {
          const v = handlesReport(args)
          const lines = []
          lines.push('句柄按类型（窗口 ' + v.windowSec + 's，总数 ' + v.totalBefore + ' → ' + v.totalAfter + '，Δ' + v.totalDelta + '）')
          const rows = (v.rows || []).filter((r) => r.after > 0).slice(0, 8)
          if (rows.length === 0) {
            lines.push('还没有采样点（插件刚启动，或窗口内没有数据）')
          } else {
            for (const r of rows) {
              lines.push('- ' + r.type + '：' + r.before + ' → ' + r.after + '（' + (r.delta >= 0 ? '+' : '') + r.delta + '）'
                + (r.hint ? ' · ' + r.hint : ''))
            }
            lines.push('')
            lines.push(v.note)
            if (v.suspect === null && v.totalDelta > 0) {
              lines.push('没有任何单类占到增量的 ' + Math.round((0.3) * 100) + '% 以上 —— 通常是缓存/连接池在正常增长，不是泄漏')
            }
          }
          return { value: v, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      },
    ]

    toolCtx.effect(() => {
      const disposers = []
      for (const d of defs) {
        const dispose = toolCtx.tools.register({
          name: d.name,
          description: d.description,
          parameters: d.parameters,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render(_args, value) {
              // 摘要由 execute 算好挂在 WeakMap 上；退化时给截断 JSON
              const cached = value !== null && typeof value === 'object' ? textOf.get(value) : undefined
              return [{ type: 'text', text: typeof cached === 'string' ? cached : JSON.stringify(value).slice(0, 4000) }]
            },
          },
          async execute(args) {
            const r = await d.execute(args || {})
            if (r && r.value !== null && typeof r.value === 'object' && r.content && r.content[0] && typeof r.content[0].text === 'string') {
              textOf.set(r.value, r.content[0].text)
            }
            return r.value
          },
        })
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      return () => {
        for (const d of disposers) {
          try { d() } catch (error) { /* 忽略 */ }
        }
      }
    }, 'perf: agent 工具')
  })

  ctx.effect(() => () => collector.dispose(), 'perf: 采集器释放')

  // 启动横幅：一行说清「跑起来了 / 什么版本 / 哪些能力拿到了 / 有没有降级」
  console.log('[perf] v' + PKG_VERSION + ' 已加载 · 宿主 ' + diag.host.version
    + ' · tools=' + (diag.services.tools ? 'ok' : 'MISSING')
    + ' · webServer=' + (diag.services.webServer ? 'ok' : 'MISSING')
    + (diag.gaps.length === 0 ? ' · 无降级' : ' · 降级 ' + diag.gaps.length + ' 项 → GET /perf/diag'))

  // 启动 5 秒后写一份给人看的诊断报告（此时 service 注入已定型）
  const reportTimer = setTimeout(() => {
    try {
      // 引擎 1.5 秒起、约 1.2 秒一轮，5 秒时快照已经能判"当前有没有 Ring0 权限"了 —— 再探一次，
      // 这样 reportLines 第四节（降级项）里不会漏掉"CPU 功耗不可读"这条（P1-8）
      probeGaps()
      writeDiagnoseReport(diagReport(), true)
    } catch (error) { /* 报告不能成为故障源 */ }
  }, 5000)
  if (typeof reportTimer.unref === 'function') reportTimer.unref()
}

/**
 * 对外入口：包一层，插件起不来时至少留下一份人看得懂的报告。
 *
 * 注意这里**必须 rethrow** —— 吞掉异常会让宿主的插件状态显示"正常"、
 * 而实际一个工具都没注册，反而更难查。
 */
export function apply(ctx, rawConfig) {
  try {
    return applyInner(ctx, rawConfig)
  } catch (error) {
    const file = path.join(PLUGIN_DIR, 'tmp', '诊断报告.txt')
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      writeReport(file, [
        'dsh-perf 启动失败',
        '时间：' + new Date().toLocaleString('zh-CN'),
        '插件版本：' + PKG_VERSION + '（build ' + VERSION + '）',
        '宿主进程：' + String(process.execPath),
        'Node：' + process.version + ' · ' + process.platform + '/' + process.arch,
        '',
        '原因：',
        '  ' + describeError(error),
        '',
        '怎么办：',
        '  1. 先看上面的原因。若是「某个 API 不存在 / 不是函数」，说明当前宿主版本与本插件不匹配',
        '  2. 跑插件目录下的 诊断.ps1 —— 它独立检查宿主版本、profile 配置、依赖文件，',
        '     不依赖宿主是否成功加载本插件',
        '  3. 临时停用：把 profile 的 cordis.patch.yml 里 perf-probe 那段注掉，再重启宿主',
        '',
        '完整堆栈：',
        String(error && error.stack ? error.stack : error),
      ])
    } catch (e2) {
      // 报告都写不了，只能打日志
    }
    console.error('[perf] 启动失败：' + describeError(error))
    throw error
  }
}
