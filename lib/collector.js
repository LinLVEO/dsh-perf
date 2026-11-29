// @ts-check
/**
 * dsh-perf / collector.js —— 系统与进程指标采集（无第三方依赖）
 *
 * 设计约束（为什么写成这样）：
 * 1. **自身开销必须可测**：每个 tick 采集耗时单独记（selfSamples），
 *    用户要测的正是"开销"，工具本身不能是黑箱。
 * 2. **不跑子进程**：磁盘 IO / GPU 这类需要 wmic/PDH 的指标，第一版不做 ——
 *    起进程测开销，测出来的开销是被测对象。
 * 3. **事件循环延迟是主指标**：DSH 卡不卡，先看事件循环 p50/p99，
 *    而不是看 CPU 占用（单核占满但队列很短 = 不卡；CPU 30% 但 p99 500ms = 卡）。
 * 4. CPU 给两个口径：`procCorePct`（占**一个逻辑处理器**的百分比，单线程最多 100、
 *    多线程可叠加到 核数×100）与 `procHostPct`（占全机百分比），避免"到底多少才算高"的口径混乱。
 *    ⚠️ 别叫它「单核」—— 用户看到 1000 多会以为是 10 个物理核；这机器是 8 核 16 线程，
 *    100% = 1 条逻辑处理器跑满，上限 1600% = 16 条全满（= 8 个物理核 × 每核 2 线程）。
 */
import os from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'

const CORES = Math.max(1, os.cpus().length)

/** 读一次全机 CPU 累计时间（毫秒）。 */
function readSysCpu() {
  let idle = 0
  let total = 0
  const cpus = os.cpus()
  for (let i = 0; i < cpus.length; i += 1) {
    const t = cpus[i].times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { idle, total }
}

/** 进程活跃资源按类型计数（句柄泄漏的第一现场）。 */
function countResources() {
  const out = {}
  let all = 0
  try {
    const list = process.getActiveResourcesInfo ? process.getActiveResourcesInfo() : []
    all = list.length
    for (let i = 0; i < list.length; i += 1) {
      const k = list[i]
      out[k] = (out[k] === undefined ? 0 : out[k]) + 1
    }
  } catch (error) {
    // 老运行时没有该 API：留空即可，不影响其它指标
  }
  return { total: all, byType: out }
}

function mb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10
}

export class Collector {
  /** @param {number} tickMs 采样间隔（毫秒） */
  constructor(tickMs) {
    this.tickMs = tickMs > 0 ? tickMs : 1000
    /** 事件循环延迟直方图（纳秒精度，每 tick 重置）。 */
    this.h = monitorEventLoopDelay({ resolution: 20 })
    this.h.enable()
    this.lastCpu = process.cpuUsage()
    this.lastSys = readSysCpu()
    this.lastTs = Date.now()
    /** 采集自身耗时样本（毫秒），保留最近 200 个用于 p50/p99。 */
    this.selfSamples = []
    this.points = 0
  }

  /** 采样一次。@returns {object} */
  sample() {
    const t0 = Date.now()
    const now = t0
    const dtMs = Math.max(1, now - this.lastTs)

    // ---- 进程 CPU ----
    const cpu = process.cpuUsage()
    const dUser = cpu.user - this.lastCpu.user
    const dSys = cpu.system - this.lastCpu.system
    this.lastCpu = cpu
    const procCorePct = ((dUser + dSys) / 1000 / dtMs) * 100
    const procHostPct = procCorePct / CORES

    // ---- 全机 CPU ----
    const sys = readSysCpu()
    const dTotal = sys.total - this.lastSys.total
    const dIdle = sys.idle - this.lastSys.idle
    this.lastSys = sys
    const sysPct = dTotal > 0 ? ((dTotal - dIdle) / dTotal) * 100 : 0

    // ---- 内存 ----
    const mem = process.memoryUsage()
    const totalMem = os.totalmem()
    const freeMem = os.freemem()

    // ---- 事件循环延迟（本 tick 内的分布）----
    let elP50 = 0
    let elP99 = 0
    let elMax = 0
    try {
      elP50 = Math.round((this.h.percentile(50) / 1e6) * 10) / 10
      elP99 = Math.round((this.h.percentile(99) / 1e6) * 10) / 10
      elMax = Math.round((this.h.max / 1e6) * 10) / 10
      this.h.reset()
    } catch (error) {
      // 直方图异常不阻断采样
    }

    // ---- 定时器漂移：设定 tickMs，实际隔了多久 ----
    const driftMs = Math.round((dtMs - this.tickMs) * 10) / 10
    this.lastTs = now
    this.points += 1

    const res = countResources()
    const point = {
      ts: now,
      /** 采集自身耗时（毫秒）——工具自己的开销 */
      selfMs: 0,
      procCorePct: Math.round(procCorePct * 10) / 10,
      procHostPct: Math.round(procHostPct * 10) / 10,
      sysPct: Math.round(sysPct * 10) / 10,
      rssMb: mb(mem.rss),
      heapUsedMb: mb(mem.heapUsed),
      heapTotalMb: mb(mem.heapTotal),
      extMb: mb(mem.external),
      sysUsedPct: totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10 : 0,
      sysFreeMb: mb(freeMem),
      elP50,
      elP99,
      elMax,
      handles: res.total,
      handlesByType: res.byType,
      driftMs,
      cores: CORES,
    }

    const selfMs = Math.round((Date.now() - t0) * 100) / 100
    point.selfMs = selfMs
    this.selfSamples.push(selfMs)
    if (this.selfSamples.length > 200) this.selfSamples.shift()
    return point
  }

  /** 采集器自身开销的分布（回答"这个插件自己吃掉多少"）。 */
  selfReport() {
    const s = this.selfSamples.slice().sort((a, b) => a - b)
    const pick = (p) => (s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))])
    let sum = 0
    for (let i = 0; i < s.length; i += 1) sum += s[i]
    return {
      samples: s.length,
      p50Ms: Math.round(pick(50) * 100) / 100,
      p99Ms: Math.round(pick(99) * 100) / 100,
      maxMs: s.length === 0 ? 0 : Math.round(s[s.length - 1] * 100) / 100,
      avgMs: s.length === 0 ? 0 : Math.round((sum / s.length) * 100) / 100,
      /** 每秒额外 CPU 时间占比（粗略）：自耗 / tickMs */
      tickMs: this.tickMs,
    }
  }

  dispose() {
    try {
      this.h.disable()
    } catch (error) {
      // 忽略
    }
  }
}
