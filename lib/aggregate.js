// @ts-check
/**
 * dsh-perf / aggregate.js —— 事件归因与分位统计（纯函数式，可离线回归）
 *
 * 核心口径（**这是这个插件真正想回答的问题**）：
 *
 *   一轮 = user/message → turn/end 的墙钟时间
 *   一轮 = 工具耗时(实测) + 模型与排队耗时(墙钟 − 工具)
 *
 * 所以每条 turn 记录同时保存 wallMs 与 toolMs：
 * `modelMs = wallMs - toolMs` 就是"模型思考 + HTTP 等待 + 排队"的净开销。
 * 没有这一层，只能看到"这一轮很久"却分不清是工具慢还是模型慢。
 *
 * 其它口径：
 * - 工具耗时 = 本地收到 tool/call 的时刻 → 收到 tool/result 的时刻（事件即时派发，毫秒级）
 * - 失败判据：tool/result 的内容块里任一 `isError === true`
 * - 样本保留：每个工具名最近 N 个耗时（默认 1000），分位在快照时用排序算（不做近似估算）
 * - 序列保留：最近 retainSec 个采样点（环形，覆盖即丢最旧）
 */
const MAX_TURNS = 500
const MAX_SLOW = 300

function pct(sorted, p) {
  if (sorted.length === 0) return 0
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[i]
}

function round1(v) {
  return Math.round(v * 10) / 10
}

/** tool/result 的内容块里有没有 isError。 */
function isErrorResult(content) {
  if (!Array.isArray(content)) return false
  for (let i = 0; i < content.length; i += 1) {
    const b = content[i]
    if (b && b.isError === true) return true
  }
  return false
}

export class Agg {
  constructor(options) {
    const o = options || {}
    this.maxSamples = o.maxSamples > 0 ? o.maxSamples : 1000
    this.retainSec = o.retainSec > 0 ? o.retainSec : 900
    this.slowToolMs = o.slowToolMs > 0 ? o.slowToolMs : 800

    /** 工具名 → { samples:[ms], errors, lastMs, lastAt, totalMs } */
    this.tools = new Map()
    /** 会话 → { toolCalls, toolMs, turns, lastTurnMs } */
    this.sessions = new Map()
    /** 事件类型计数（诊断用：确认事件到底叫什么） */
    this.eventCounts = new Map()
    /** 待配对 callId → { tool, at, sessionId, turn, step } */
    this.pending = new Map()
    /** 进行中的 turn：sessionId → { startTs, toolCalls, toolMs, toolTop } */
    this.openTurns = new Map()
    /** 已结算的 turn 环形 */
    this.turns = []
    /** 慢事件环形（工具耗时超阈值） */
    this.slow = []
    /** 序列环形（采集点） */
    this.series = []
    this.toolTotal = 0
    this.toolErrorTotal = 0
    this.turnTotal = 0
  }

  /** 统一事件入口。@param {string} sessionId @param {any} event */
  onEvent(sessionId, event) {
    if (!event || typeof event.type !== 'string') return
    const type = event.type
    this.eventCounts.set(type, (this.eventCounts.get(type) === undefined ? 0 : this.eventCounts.get(type)) + 1)
    const data = event.data
    const now = Date.now()

    if (type === 'user/message') {
      // 只对真人提问开 turn（注入块不算）—— 与 op-log 同口径
      const kind = data && data.source && data.source.kind
      if (kind !== 'user') return
      this.openTurns.set(sessionId, { startTs: now, toolCalls: 0, toolMs: 0, toolTop: {} })
      return
    }

    if (type === 'tool/call') {
      if (!data || typeof data.callId !== 'string') return
      const tool = typeof data.name === 'string' ? data.name : 'unknown'
      this.pending.set(data.callId, {
        tool,
        at: now,
        sessionId,
        turn: typeof data.turn === 'number' ? data.turn : undefined,
        step: typeof data.step === 'number' ? data.step : undefined,
      })
      return
    }

    if (type === 'tool/result') {
      const src = data && data.message && data.message.source
      const callId = src && typeof src.callId === 'string' ? src.callId : undefined
      if (callId === undefined) return
      const call = this.pending.get(callId)
      if (call === undefined) return
      this.pending.delete(callId)
      const ms = Math.max(0, now - call.at)
      const ok = !isErrorResult(data.message.content)
      this.observeTool(call, ms, ok)
      const open = this.openTurns.get(call.sessionId)
      if (open !== undefined) {
        open.toolCalls += 1
        open.toolMs += ms
        open.toolTop[call.tool] = round1((open.toolTop[call.tool] === undefined ? 0 : open.toolTop[call.tool]) + ms)
      }
      return
    }

    if (type === 'turn/end') {
      const open = this.openTurns.get(sessionId)
      if (open === undefined) return
      this.openTurns.delete(sessionId)
      const wallMs = Math.max(0, now - open.startTs)
      this.turnTotal += 1
      this.turns.push({
        sessionId,
        turn: typeof data === 'object' && data !== null && typeof data.turn === 'number' ? data.turn : undefined,
        startTs: open.startTs,
        wallMs,
        toolMs: Math.round(open.toolMs),
        /** 模型 + 等待 + 排队的净开销（本轮墙钟减工具实测） */
        modelMs: Math.max(0, Math.round(wallMs - open.toolMs)),
        toolCalls: open.toolCalls,
        toolTop: open.toolTop,
      })
      if (this.turns.length > MAX_TURNS) this.turns.shift()
      return
    }
  }

  /** 记一次工具耗时。 */
  observeTool(call, ms, ok) {
    const name = call.tool
    let t = this.tools.get(name)
    if (t === undefined) {
      t = { samples: [], errors: 0, lastMs: 0, lastAt: 0, totalMs: 0 }
      this.tools.set(name, t)
    }
    t.samples.push(ms)
    if (t.samples.length > this.maxSamples) t.samples.shift()
    t.totalMs += ms
    t.lastMs = ms
    t.lastAt = Date.now()
    this.toolTotal += 1
    if (!ok) {
      t.errors += 1
      this.toolErrorTotal += 1
    }
    let s = this.sessions.get(call.sessionId)
    if (s === undefined) {
      s = { toolCalls: 0, toolMs: 0, turns: 0, slowCount: 0 }
      this.sessions.set(call.sessionId, s)
    }
    s.toolCalls += 1
    s.toolMs += ms

    if (ms >= this.slowToolMs) {
      s.slowCount += 1
      this.slow.push({
        at: Date.now(),
        tool: name,
        ms,
        ok,
        sessionId: call.sessionId,
        turn: call.turn,
        step: call.step,
      })
      if (this.slow.length > MAX_SLOW) this.slow.shift()
    }
  }

  /** 存一个采集点（环形）。 */
  pushSeries(point) {
    this.series.push(point)
    if (this.series.length > this.retainSec) this.series.shift()
  }

  /** 工具榜：按总耗时倒序。 */
  toolTable() {
    const rows = []
    for (const [name, t] of this.tools) {
      const sorted = t.samples.slice().sort((a, b) => a - b)
      let sum = 0
      for (let i = 0; i < sorted.length; i += 1) sum += sorted[i]
      rows.push({
        name,
        count: t.samples.length,
        totalMs: Math.round(t.totalMs),
        avgMs: sorted.length === 0 ? 0 : round1(sum / sorted.length),
        p50: round1(pct(sorted, 50)),
        p90: round1(pct(sorted, 90)),
        p99: round1(pct(sorted, 99)),
        max: round1(sorted.length === 0 ? 0 : sorted[sorted.length - 1]),
        lastMs: round1(t.lastMs),
        errors: t.errors,
      })
    }
    rows.sort((a, b) => b.totalMs - a.totalMs)
    return rows
  }

  /** 序列切片：metric 名 + 窗口 + 步长聚合（max 保峰、avg 平滑）。 */
  seriesSlice(metric, windowSec, stepSec, mode) {
    const now = Date.now()
    const from = now - windowSec * 1000
    const stepMs = Math.max(200, (stepSec > 0 ? stepSec : 1) * 1000)
    const buckets = new Map()
    for (let i = 0; i < this.series.length; i += 1) {
      const p = this.series[i]
      if (p.ts < from) continue
      const v = p[metric]
      if (typeof v !== 'number') continue
      const key = Math.floor(p.ts / stepMs) * stepMs
      const cur = buckets.get(key)
      if (cur === undefined) buckets.set(key, { sum: v, n: 1, max: v })
      else {
        cur.sum += v
        cur.n += 1
        if (v > cur.max) cur.max = v
      }
    }
    const out = []
    for (const [ts, b] of buckets) {
      out.push({ ts, v: round1(mode === 'max' ? b.max : b.sum / b.n) })
    }
    out.sort((a, b) => a.ts - b.ts)
    return out
  }

  /** 快照（给 UI 与 agent 同一份数据，避免两套口径）。 */
  snapshot(options) {
    const o = options || {}
    const recent = this.series.length > 0 ? this.series[this.series.length - 1] : undefined
    const turnsWindow = o.turnWindow > 0 ? o.turnWindow : 20
    const recentTurns = this.turns.slice(-turnsWindow).map((t) => ({
      turn: t.turn,
      session: String(t.sessionId).slice(-8),
      wallMs: t.wallMs,
      toolMs: t.toolMs,
      modelMs: t.modelMs,
      toolCalls: t.toolCalls,
      toolTop: t.toolTop,
    }))
    const sessionRows = []
    for (const [id, s] of this.sessions) {
      sessionRows.push({
        session: String(id).slice(-8),
        toolCalls: s.toolCalls,
        toolMs: Math.round(s.toolMs),
        slowCount: s.slowCount,
      })
    }
    sessionRows.sort((a, b) => b.toolMs - a.toolMs)
    // 进行中的轮次（还没有 turn/end）：用户问"这轮怎么这么久"时，等 turn/end 才有数就太晚了
    const openRows = []
    for (const [id, t] of this.openTurns) {
      const wallMs = Math.max(0, Date.now() - t.startTs)
      openRows.push({
        session: String(id).slice(-8),
        elapsedMs: wallMs,
        toolMs: Math.round(t.toolMs),
        /** 模型 + 等待（这一轮还在跑，随时会变） */
        modelMs: Math.max(0, Math.round(wallMs - t.toolMs)),
        toolCalls: t.toolCalls,
        toolTop: t.toolTop,
      })
    }
    openRows.sort((a, b) => b.elapsedMs - a.elapsedMs)
    return {
      now: recent,
      toolTotal: this.toolTotal,
      toolErrorTotal: this.toolErrorTotal,
      turnTotal: this.turnTotal,
      tools: this.toolTable().slice(0, o.topN > 0 ? o.topN : 12),
      recentTurns,
      /** 进行中的轮次（最多 5 条，按已花时间倒序） */
      openTurns: openRows.slice(0, 5),
      sessions: sessionRows.slice(0, 8),
      slow: this.slow.slice(-(o.slowN > 0 ? o.slowN : 10)).reverse(),
      eventCounts: Object.fromEntries(this.eventCounts),
      seriesLen: this.series.length,
    }
  }

  reset() {
    this.tools.clear()
    this.sessions.clear()
    this.slow.length = 0
    this.turns.length = 0
    this.pending.clear()
    this.openTurns.clear()
    this.eventCounts.clear()
    this.toolTotal = 0
    this.toolErrorTotal = 0
    this.turnTotal = 0
  }
}
