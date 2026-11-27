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
 *   1. **系统层**：进程 CPU（单核口径 + 全机口径）、RSS/堆、全机 CPU/内存、句柄数、定时器漂移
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
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Collector } from './lib/collector.js'
import { Agg } from './lib/aggregate.js'
import { readTraceRows, summarizeRows, summarizeGroups, pickTargets } from './lib/trace-rows.js'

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
  warnElP99Ms: 0,
  /**
   * 常驻引擎的采样间隔（毫秒）。
   * 用户 2026-11-27 定：引擎常驻更好 —— 25.9MB 内存 + 5% 单核（250ms）/~2.5%（500ms），
   * 换"随时有数、trace 不用预热"。500 是精度与开销的折中。
   */
  engineIntervalMs: 500,
  /** 自动日志：某进程 CPU 或内存超阈值时，引擎自己写一份 CSV（用户 2026-11-27 要求）。 */
  autoLogEnabled: true,
  /** 触发阈值：CPU 占单核百分比 */
  autoLogCpuPct: 60,
  /** 触发阈值：工作集 MB */
  autoLogMemMb: 2000,
  /** 连续低于阈值多久算"这一段结束"（秒） */
  autoLogHoldSec: 5,
  /** 单段最长记多久（秒），超了就收尾另起一段 */
  autoLogDurationSec: 20,
  /** tmp 下日志保留天数（默认 7 天，超期自动删） */
  retentionDays: 7,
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

export function apply(ctx, rawConfig) {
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

  function finishAutoLog(pid) {
    const t = autoTrack.get(pid)
    if (t === undefined) return
    autoTrack.delete(pid)
    if (t.rows.length < 2) return
    try {
      fs.mkdirSync(LOGS_AUTO_DIR, { recursive: true })
      const safe = String(t.name || 'proc').replace(/[^\w.\-]+/g, '_')
      const trigger = t.reason === 'cpu'
        ? 'cpu' + Math.round(t.peakCpu) + 'pct'
        : 'mem' + Math.round(t.peakWs / 1024) + 'mb'
      const file = path.join(
        LOGS_AUTO_DIR,
        'auto-' + fileStamp(t.startTs) + '-' + safe + '-pid' + pid + '-' + trigger + '.csv',
      )
      const lines = [
        '# source=auto',
        '# trigger=' + (t.reason === 'cpu' ? 'cpu >= ' + cfg.autoLogCpuPct + '%' : 'mem >= ' + cfg.autoLogMemMb + 'MB'),
        '# peak= cpu ' + t.peakCpu + '% ws ' + Math.round(t.peakWs / 1024) + 'MB',
        '# range=' + new Date(t.startTs).toISOString() + ' ~ ' + new Date().toISOString(),
        'ts,iso,pid,name,cpu_pct,ws_kb,priv_kb,handles,threads',
      ]
      for (const r of t.rows) {
        lines.push([r.ts, new Date(r.ts).toISOString(), r.pid, r.name, r.cpu, r.wsKb, r.privKb, r.handles, r.threads].join(','))
      }
      fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    } catch (error) {
      console.error('[perf] 自动日志写盘失败：' + String(error && error.message))
    }
  }

  /** 每个采样 tick 调一次：判定阈值、维护自动记录、处理互斥。 */
  function autoTraceTick() {
    if (!cfg.autoLogEnabled) return
    let j = null
    try {
      const st = fs.statSync(SNAPSHOT_FILE)
      if (Date.now() - st.mtimeMs > PROCS_STALE_MS) return
      j = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'))
    } catch (error) {
      return
    }
    const list = Array.isArray(j.list) ? j.list : []
    const now = Date.now()
    for (const p of list) {
      // ① 已被指定写入占用 → 不重复记；之前若在自动记，立刻收尾让位
      if (manualTargets.has(p.pid)) {
        if (autoTrack.has(p.pid)) finishAutoLog(p.pid)
        continue
      }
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
    for (const [pid, t] of autoTrack) {
      const lifeMs = now - t.startTs
      const idleMs = now - t.lastAbove
      if (lifeMs >= cfg.autoLogDurationSec * 1000 || idleMs >= cfg.autoLogHoldSec * 1000) {
        finishAutoLog(pid)
      }
    }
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
  const offEvent = ctx.on('session/event', (session, event) => {
    try {
      const id = session && typeof session.id === 'string' ? session.id : 'unknown'
      agg.onEvent(id, event)
    } catch (error) {
      console.error('[perf] 事件归因异常：' + String(error && error.message))
    }
  })
  ctx.effect(() => () => offEvent(), 'perf: session/event 订阅')

  // ---------- 4. 统一取数（UI / HTTP / tool 三处共用，避免三套口径）----------
  // ---------- 4a. 常驻引擎（插件加载即起、卸载即停）----------
  // 为什么常驻：一次性 spawn 每次要 2.7 秒（LHM 初始化），而 trace / 对比分析要反复取样。
  // 开销实测：25.9MB 内存；250ms 间隔时 5% 单核，500ms 时约 2.5%，引擎自身扫描 1~16ms/轮。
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

/** 保证有一个引擎在写快照；返回 reused / spawned / backoff / failed:xxx。**永不 throw。** */
  function ensureEngine() {
    // 退避：连续失败后按 3s / 12s / 27s… 递增，最长 60s 一次
    const now = Date.now()
    if (engineFailCount > 0 && now - engineFailAt < Math.min(60000, 3000 * engineFailCount * engineFailCount)) {
      return 'backoff'
    }
    const age = engineAgeMs()
    if (age >= 0 && age <= 3000) return 'reused'
    if (residentEngine !== null && residentEngine.exitCode === null) return 'reused'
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
    return out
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
    // 采样间隔由常驻引擎的 cfg 决定；若调用方要求更密，临时把 interval.txt 调小（下轮生效）
    if (intervalMs < cfg.engineIntervalMs) {
      try { fs.writeFileSync(INTERVAL_FILE, String(intervalMs), 'utf8') } catch (error) { /* 忽略 */ }
    }

    // ② 采样
    const samples = []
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

    // ③ 引擎不收（常驻由插件生命周期管；用户 2026-11-27 定：反正不吃性能）
    //    但互斥登记要撤掉，自动日志才能重新接管这些进程
    clearTimeout(releaseTimer)
    for (const pid of myTargets) manualTargets.delete(pid)

    if (samples.length === 0) {
      return {
        ok: false,
        match,
        samples: 0,
        hint: '没采到样本：确认进程名子串写对了（大小写不敏感，取的是 exe 名如 "DeepSeek Harness.exe"），或者用 pid。',
      }
    }

    // ④ 按 pid 分组统计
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

    // ⑤ 落盘
    // label = 实验名（"方案A / 8bit量化 / 冷启动" 之类），写进文件名与 meta 头，
    // 这样同一场景的不同方案天然排在一起，perf_compare 能按 label 前缀捞。
    const label = typeof a.label === 'string' && a.label.trim() !== '' ? a.label.trim().replace(/[^\w.一-龥\-]+/g, '_') : ''
    const base = stats[0].name.replace(/[^\w.\-]+/g, '_')
    const file = typeof a.out === 'string' && a.out.trim() !== ''
      ? (a.out.indexOf(':') > 0 || a.out.indexOf('\\') >= 0 ? a.out : LOGS_MANUAL_DIR + '\\' + a.out)
      : LOGS_MANUAL_DIR + '\\' + (label !== '' ? label + '-' + fileStamp(Date.now()) : base + '-' + fileStamp(Date.now())) + '.' + format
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

    return {
      ok: true,
      match,
      label,
      durationSec,
      intervalMs,
      format,
      file,
      sampleRows: samples.length,
      processCount: stats.length,
      stats,
    }
  }

  // ---------- 4d. 方案对比（读多份 trace 出并排表）----------
  /** 读一份 trace（CSV 或 JSONL），跳过 # 注释与表头。 */

  /** 单份 trace 的统计（与分析口径一致，供 compare 用）。 */

  /** files / labels → 实际文件路径（label 按「前缀 + 最近修改」捞）。 */
  function resolveTraceFiles(list) {
    const out = []
    for (const item of list) {
      const s = String(item || '')
      if (s === '') continue
      if (s.indexOf(':') > 0) { out.push(s); continue }
      const direct = LOGS_MANUAL_DIR + '\\' + s
      if (fs.existsSync(direct)) { out.push(direct); continue }
      let best = null
      let bestM = 0
      try {
        for (const f of fs.readdirSync(LOGS_MANUAL_DIR)) {
          if (f.indexOf(s) === 0) {
            const m = fs.statSync(LOGS_MANUAL_DIR + '\\' + f).mtimeMs
            if (m > bestM) { best = LOGS_MANUAL_DIR + '\\' + f; bestM = m }
          }
        }
      } catch (error) { /* traces 目录还没有 */ }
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
    if (files.length < 2) throw new Error('按给定的名字只找到 ' + files.length + ' 份 trace，检查 traces 目录：' + LOGS_MANUAL_DIR)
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
      items.push({
        file: f,
        label: f.split('\\').pop().replace(/\.(csv|jsonl)$/i, ''),
        processCount: groups.length,
        /** 主实例（内存峰值最大）= 方案之间对齐比较的对象 */
        main: groups.length > 0 ? groups[0] : null,
        others: groups.slice(1, 4),
        error: groups.length === 0 ? '没有有效数据行（全是 # 注释？）' : null,
      })
    }
    return { ok: true, dir: LOGS_MANUAL_DIR, count: items.length, items }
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
        dir: cfg.dir === '' ? '(未落盘)' : cfg.dir,
      },
      self: collector.selfReport(),
      tickErrors,
      sinkError: sink.error,
      ...snap,
    }
  }

  function series(args) {
    const a = args || {}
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
    return { count: snap.recentTurns.length, turns: snap.recentTurns }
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

  // ---------- 5. HTTP：POST /perf/<endpoint> ----------
  // 与 dsh-op-log 同一套 webServer 前缀路由写法（0.1.5-rc.3 起 connection.rpc 静默失效，别再用那条路）。
  // 回包同时支持两种消费者：
  //   · RPC 信封（浏览器半用）：{ type:'server-response', rpcId, result:{ok,value} }
  //   · 裸 JSON（curl / 脚本用）：请求体里没有 rpcId 时直接回 value
  ctx.inject(['webServer'], (webCtx) => {
    const handle = async (endpoint, args) => {
      switch (endpoint) {
        case 'snapshot': return { ok: true, value: snapshot(args) }
        case 'series': return { ok: true, value: series(args) }
        case 'turns': return { ok: true, value: turns(args) }
        case 'slow': return { ok: true, value: slow(args) }
        case 'marks': return { ok: true, value: { marks } }
        case 'mark': return { ok: true, value: mark(args) }
        case 'procs': return { ok: true, value: await procsSnapshot(args) }
        case 'trace': return { ok: true, value: await traceProcess(args) }
        case 'compare': return { ok: true, value: await compareTraces(args) }
        case 'self': return { ok: true, value: { self: collector.selfReport(), sinkError: sink.error, tickErrors } }
        case 'reset': agg.reset(); return { ok: true, value: { ok: true, note: '统计已清零（采样序列保留）' } }
        case 'debug': return { ok: true, value: {
          version: VERSION,
          config: cfg,
          points: agg.series.length,
          tools: [...agg.tools.keys()],
          eventCounts: Object.fromEntries(agg.eventCounts),
        } }
        default: return { ok: false, error: { code: 'BAD_ENDPOINT', message: '未知端点：' + String(endpoint) + '（可用 snapshot/series/turns/slow/marks/mark/self/reset/debug）' } }
      }
    }

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/perf',
      handler: async (req, res) => {
        const send = (status, body) => {
          const buf = Buffer.from(JSON.stringify(body), 'utf8')
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(buf.byteLength),
            'cache-control': 'no-store',
          })
          res.end(buf)
        }
        if (req.method !== 'POST') { send(405, { error: '本路由只接受 POST（body 里放 args）' }); return }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        } catch (error) {
          send(400, { error: 'body 不是 JSON' })
          return
        }
        const url = new URL(req.url === undefined ? '/perf' : req.url, 'http://localhost')
        const endpoint = url.pathname.slice('/perf'.length).replace(/^\/+/, '')
        const hasEnvelope = body !== null && typeof body === 'object' && typeof body.rpcId === 'string'
        const args = body !== null && typeof body === 'object'
          ? (hasEnvelope && body.payload && body.payload.args !== undefined ? body.payload.args : (body.args !== undefined ? body.args : body))
          : {}
        let result
        try {
          result = await handle(endpoint, args)
        } catch (error) {
          // 兜底：端点内部抛异常绝不能冒泡到 webServer（未处理的 rejection 会终止宿主）
          result = {
            ok: false,
            error: { code: 'HANDLER_ERROR', message: String(error && error.message ? error.message : error) },
          }
        }
        if (hasEnvelope) send(200, { type: 'server-response', rpcId: body.rpcId, result })
        else send(200, result.ok ? result.value : { error: result.error })
      },
    }), 'perf: /perf rpc route')
    console.log('[perf] 数据通道已注册：POST /perf/<snapshot|series|turns|slow|marks|mark|self|reset|debug>')
  })

  // ---------- 6. Agent 工具（结构化 + 中文摘要）----------
  ctx.inject(['tools'], (toolCtx) => {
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
        description: '【何时用】用户说卡、慢、卡顿、内存涨、机器变吵，或要做性能相关任务前留基线时，先调它。读取 DSH 性能快照：进程 CPU（单核/全机两种口径）、RSS/堆内存、全机 CPU 与内存、事件循环延迟 p50/p99/max、句柄数、定时器漂移、工具耗时榜（含 p50/p90/p99/失败数）、最近若干轮的开销分解（wallMs = toolMs + modelMs）。排查卡顿、内存增长、哪个工具最贵时用它。',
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
            lines.push('进程 CPU：' + now.procCorePct + '%（单核口径）/ 全机 ' + now.sysPct + '%；RSS ' + now.rssMb + 'MB，堆 ' + now.heapUsedMb + '/' + now.heapTotalMb + 'MB')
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
        description: '【何时用】要查「谁在吃 CPU/内存/句柄」、机器变吵、风扇起飞、有进程僵尸占内存时用（比手写 Get-Process 更全，含父 PID 与全机口径）。读**进程级**快照：由 FLINT_CHAN 写的 perfcore.exe 引擎直接问 Win32（toolhelp32 + psapi）拿到每个进程的 CPU%（单核口径）、工作集 KB、私有字节 KB、句柄数、线程数、父 PID，另附全机合计与按核数折算的全机占用。可按 cpu / mem / handles 排序取前 N。排查"哪个进程在吃资源"时用它，比 perf_snapshot 的进程内视图更细。**会按需自动启动本机 FLC 引擎（用户不用手动跑任何程序、不弹 UAC），约 2.8s 出数；引擎已在跑时直接读它的文件。**',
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
            out: { type: 'string', description: '输出文件名（相对 traces 目录）或绝对路径；不填自动按 label/进程名-时间戳' },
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

  console.log('[perf] 已启动 ' + VERSION + '（tick ' + cfg.tickMs + 'ms，保留 ' + cfg.retainSec + 's，慢工具阈值 ' + cfg.slowToolMs + 'ms' + (cfg.dir === '' ? '，未落盘)' : '，落盘到 ' + cfg.dir + ')'))
}