// @ts-check
/**
 * dsh-perf / logstore.js —— 自动日志的**存储与检索**（纯函数 + 文件操作，不碰 cordis）。
 *
 * 2026-11-28 用户口径（三条一起定的）：
 *   1. 「日志文件同天就要一个」—— 一行数据自带 ts/iso 时间戳，文件名不必再编码时间，
 *      所以命名从 `auto-<HHMMSS>-<进程>-pid<N>-<触发>.csv`（一段一个）改成
 *      `auto-<yyyyMMdd>-<进程>-pid<N>.csv`（同一天同一进程一个文件，**追加写**）。
 *   2. 「某个日志文件太大时报警但不停止书写」—— 超阈值只落一条告警，绝不中断采样。
 *   3. 「给予 agent 快速查找某个时间段的工具」—— `queryLogs()` 按时间窗过滤并聚合，
 *      让 agent 一句 `since: '-30m'` 就拿到结论，而不是去翻几千个文件。
 *
 * 设计取舍：header 只在文件首次创建时写。追加模式下改不了文件头，所以
 * 「这段峰值多少」这类派生信息不写进文件，改由查询时现算（数据本来就是全的）。
 */
import fs from 'node:fs'
import path from 'node:path'

/** `20261128` —— 只用于文件名，不参与任何计算。 */
export function dayKey(ms) {
  const d = new Date(ms)
  const p = (n) => (n < 10 ? '0' + n : String(n))
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate())
}

/** `DeepSeek Harness.exe` → `DeepSeek_Harness.exe`（文件名安全）。 */
export function safeName(name) {
  return String(name || 'proc').replace(/[^\w.\-]+/g, '_')
}

/** 同一天同一进程的唯一文件名。pid 留在名字里，进程重启后自然分文件。 */
export function autoFileName(name, pid, ms) {
  return 'auto-' + dayKey(ms) + '-' + safeName(name) + '-pid' + pid + '.csv'
}

const HEADER = [
  '# source=auto',
  '# note=append mode: one file per process per day; every row carries ts/iso',
  'ts,iso,pid,name,cpu_pct,ws_kb,priv_kb,handles,threads',
]

/**
 * 把一段采样**追加**到当天的文件；文件不存在时先写 header。
 * @returns {{ file: string, rows: number, bytes: number, created: boolean }}
 */
export function appendSegment(dir, seg) {
  const file = path.join(dir, autoFileName(seg.name, seg.pid, seg.startTs))
  let created = false
  let bytes = 0
  try {
    fs.mkdirSync(dir, { recursive: true })
    created = !fs.existsSync(file)
    const lines = []
    if (created) lines.push(...HEADER)
    for (const r of seg.rows) {
      lines.push([r.ts, new Date(r.ts).toISOString(), r.pid, r.name, r.cpu, r.wsKb, r.privKb, r.handles, r.threads].join(','))
    }
    if (lines.length > 0) fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8')
    bytes = fs.statSync(file).size
  } catch (error) {
    throw new Error('写入失败：' + String(error && error.message ? error.message : error))
  }
  return { file, rows: seg.rows.length, bytes, created }
}

/** 目录概览：文件数、总字节、最大单文件。 */
export function scanStats(dir) {
  const out = { files: 0, bytes: 0, biggest: null }
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    return out
  }
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.csv')) continue
    const full = path.join(dir, n)
    try {
      const st = fs.statSync(full)
      if (!st.isFile()) continue
      out.files += 1
      out.bytes += st.size
      if (out.biggest === null || st.size > out.biggest.bytes) out.biggest = { file: full, name: n, bytes: st.size }
    } catch (error) { /* 跳过被占用 */ }
  }
  return out
}

/** 解析时间：ISO 字符串 / epoch 毫秒 / 相对量 `-30m` `-2h` `-90s`。失败返回 null。 */
export function parseTime(v, nowMs) {
  if (typeof v === 'number' && isFinite(v)) return v
  if (typeof v !== 'string' || v === '') return null
  const s = v.trim()
  const rel = /^-(\d+)\s*([smhd])$/i.exec(s)
  if (rel !== null) {
    const n = Number(rel[1])
    const unit = rel[2].toLowerCase()
    const mult = unit === 's' ? 1000 : unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000
    return nowMs - n * mult
  }
  const t = Date.parse(s)
  return isFinite(t) ? t : null
}

const CSV_COLUMNS = ['ts', 'iso', 'pid', 'name', 'cpu_pct', 'ws_kb', 'priv_kb', 'handles', 'threads']

/**
 * 读一个 csv（兼容旧的 `auto-<HHMMSS>-…-<trigger>.csv` 与新的按天文件）。
 *
 * `maxBytes` 是读取上限（2026-12-01 安全验收加的）：原来全量 `readFileSync`，而 `/perf/logs`
 * 是**跨站也能打**的只读端点 —— 一个 20MB 文件实测同步读取 537ms，全部发生在宿主的事件循环里，
 * 期间 DSH 界面直接冻住。超限时只读**文件尾部**（日志的近期数据在尾部），
 * 截出来的第一行是半行，会被下面的列数/时间戳检查自然丢掉。
 */
export function readRows(file, maxBytes) {
  const rows = []
  let text = ''
  // 双保险：预算是 0 表示"没额度了"，绝不能理解成"不限量"（那会让预算形同虚设）
  if (typeof maxBytes === 'number' && maxBytes <= 0) return rows
  try {
    if (typeof maxBytes === 'number' && maxBytes > 0) {
      const st = fs.statSync(file)
      if (st.size > maxBytes) {
        const take = Math.floor(maxBytes)
        const buf = Buffer.alloc(take)
        const fd = fs.openSync(file, 'r')
        let read = 0
        try {
          /**
           * 必须**循环读**：`readSync` 单次不保证读满请求长度（大 buffer 在 Windows 上尤其如此），
           * 只读一次会留下 NUL 填充的尾巴，那些"行"解析不出时间戳而被静默丢掉 ——
           * 表现就是"预算生效后查不到任何行"，比不设预算更难查。
           */
          const start = Math.max(0, st.size - take)
          while (read < take) {
            const n = fs.readSync(fd, buf, read, take - read, start + read)
            if (n <= 0) break
            read += n
          }
        } finally {
          fs.closeSync(fd)
        }
        text = buf.toString('utf8', 0, read)
        const nl = text.indexOf('\n')
        if (nl >= 0) text = text.slice(nl + 1)
      } else {
        text = fs.readFileSync(file, 'utf8')
      }
    } else {
      text = fs.readFileSync(file, 'utf8')
    }
  } catch (error) {
    return rows
  }
  for (const line of text.split('\n')) {
    if (line === '' || line.charCodeAt(0) === 35 /* # */) continue
    if (line.startsWith('ts,iso,')) continue // header
    const c = line.split(',')
    if (c.length < CSV_COLUMNS.length) continue
    const ts = Number(c[0])
    if (!isFinite(ts)) continue
    rows.push({
      ts,
      pid: Number(c[2]),
      name: c[3],
      cpu: Number(c[4]),
      wsKb: Number(c[5]),
      privKb: Number(c[6]),
      handles: Number(c[7]),
      threads: Number(c[8]),
    })
  }
  return rows
}

function pctOf(sorted, p) {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

/**
 * 把 dir 参数规整成目录数组。
 *
 * 为什么允许多个目录（P1-7）：自动日志写 `tmp/logs-auto`，手动 `perf_trace` 写 `tmp/logs-manual`，
 * 两者是**同一种 CSV、同样的 9 列**（appendSegment 与 trace 都按 CSV_COLUMNS 落行），
 * 区别只在"谁触发的"。以前检索只能指一个目录，于是「那次手动 trace 里内存怎么涨的」永远查不到。
 * 所以这里接受 `dir` 为字符串（老调用点与 selftest 照旧，不动它们的语义）或字符串数组。
 */
function normalizeDirs(dirOrDirs) {
  const list = Array.isArray(dirOrDirs) ? dirOrDirs : [dirOrDirs]
  return list.filter((d) => typeof d === 'string' && d !== '')
}

/**
 * 按时间窗查日志。
 * @param {string|string[]} dirOrDirs 日志目录（一个，或若干个一起查）
 * @param {object} opts { since, until, pid, name, minCpu, limit, maxFiles, nowMs }
 * @returns 聚合结果：每个 pid 一段统计 + 按时间排序的原始行（受 limit 限制）
 */
export function queryLogs(dirOrDirs, opts) {
  const o = opts || {}
  const dirs = normalizeDirs(dirOrDirs)
  /** 回包里的 dir 字段保持"人能照着去找文件"的形态：一个目录就原样，多个用 + 连 */
  const dirLabel = dirs.length === 1 ? dirs[0] : dirs.join(' + ')
  const nowMs = o.nowMs !== undefined ? o.nowMs : Date.now()
  const until = o.until !== undefined && o.until !== null ? parseTime(o.until, nowMs) : nowMs
  const since = o.since !== undefined && o.since !== null ? parseTime(o.since, nowMs) : (until === null ? nowMs - 3600000 : until - 3600000)
  if (since === null || until === null) return { ok: false, error: '时间解析失败：since/until 用 ISO 或 -30m / -2h / -90s' }
  const from = Math.min(since, until)
  const to = Math.max(since, until)
  const limit = Math.max(1, Math.min(20000, Number(o.limit) || 500))
  const maxFiles = Math.max(1, Math.min(5000, Number(o.maxFiles) || 400))
  const pidFilter = o.pid !== undefined && o.pid !== null && String(o.pid) !== '' ? Number(o.pid) : null
  const nameFilter = typeof o.name === 'string' && o.name !== '' ? o.name.toLowerCase() : null
  const minCpu = o.minCpu !== undefined && o.minCpu !== null ? Number(o.minCpu) : null

  // 多目录一起枚举：每个候选文件记住自己所在的目录（后面 readRows 与"覆盖文件数"都要用）
  const candidates = []
  let readableDirs = 0
  for (const dir of dirs) {
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch (error) {
      continue // 这个目录还没有（首次运行很常见），其它目录照查
    }
    readableDirs += 1
    for (const n of names) {
      if (n.toLowerCase().endsWith('.csv')) candidates.push({ dir, name: n })
    }
  }
  if (readableDirs === 0) {
    return { ok: true, dir: dirLabel, files: 0, scanned: 0, matchedRows: 0, groups: [], rows: [], since: from, until: to, note: '日志目录还不存在' }
  }
  const names = candidates.map((c) => c.name)
  // 先按 mtime 倒序（最近写过的优先），再按天名过滤（新格式能直接跳过期日）
  const entries = []
  for (const c of candidates) {
    const full = path.join(c.dir, c.name)
    try {
      const st = fs.statSync(full)
      // 新格式 auto-<yyyyMMdd>-…：日期早于 since 那天、且文件当天没再写 → 跳过（省 IO，不改语义）
      const m = /^auto-(\d{8})-/.exec(c.name)
      if (m !== null) {
        const dayStart = new Date(Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8))).getTime()
        if (dayStart + 86400000 < from) continue
      }
      entries.push({ full, name: c.name, mtime: st.mtimeMs })
    } catch (error) { /* 跳过 */ }
  }
  entries.sort((a, b) => b.mtime - a.mtime)
  const scanned = entries.slice(0, maxFiles)

  const hitRows = []
  let matchedRows = 0
  /**
   * 单次查询的总读取预算（2026-12-01）：同步读盘全部发生在宿主事件循环里，实测 20MB 文本
   * 解析约 537ms、32MB 约 800ms —— 而 `/perf/logs` 是跨站可打的端点，等于把主线程借给外部网页。
   * 4MB ≈ 100ms 是可接受的单次阻塞；超了只读文件尾部并在回包里标 `bytesBudgetExceeded`。
   *
   * ⚠️ 预算耗尽必须**直接停止**，不能把 `allowance=0` 传给 readRows —— 那会被当成
   * "maxBytes 无效" 而退化成全量读（2026-12-01 复验实测：6 个 8MB 文件卡 1617ms、
   * 读了 94% 的行，正是这条预算要防的场景）。
   */
  const READ_BUDGET_BYTES = 4 * 1024 * 1024
  let readBudget = READ_BUDGET_BYTES
  let truncated = false
  const byPid = new Map()
  for (const e of scanned) {
    if (readBudget <= 0) { truncated = true; break }
    let size = 0
    try { size = fs.statSync(e.full).size } catch (error) { continue }
    const allowance = Math.min(readBudget, size)
    if (size > readBudget) truncated = true
    readBudget -= allowance
    for (const r of readRows(e.full, allowance)) {
      if (r.ts < from || r.ts > to) continue
      if (pidFilter !== null && r.pid !== pidFilter) continue
      if (nameFilter !== null && String(r.name).toLowerCase().indexOf(nameFilter) < 0) continue
      if (minCpu !== null && isFinite(minCpu) && r.cpu < minCpu) continue
      matchedRows += 1
      let g = byPid.get(r.pid)
      if (g === undefined) {
        g = { pid: r.pid, name: r.name, samples: 0, cpus: [], wsFirst: r.wsKb, wsLast: r.wsKb, wsMax: r.wsKb, handlesLast: r.handles, files: new Set(), firstTs: r.ts, lastTs: r.ts }
        byPid.set(r.pid, g)
      }
      g.samples += 1
      g.cpus.push(r.cpu)
      g.wsLast = r.wsKb
      if (r.wsKb > g.wsMax) g.wsMax = r.wsKb
      g.handlesLast = r.handles
      g.files.add(e.full)
      if (r.ts < g.firstTs) g.firstTs = r.ts
      if (r.ts > g.lastTs) g.lastTs = r.ts
      if (hitRows.length < limit) hitRows.push(r)
    }
  }

  const groups = []
  for (const g of byPid.values()) {
    const cpus = g.cpus.slice().sort((a, b) => a - b)
    let sum = 0
    for (const c of cpus) sum += c
    groups.push({
      pid: g.pid,
      name: g.name,
      samples: g.samples,
      files: g.files.size,
      cpuAvg: Math.round((sum / cpus.length) * 10) / 10,
      cpuP95: pctOf(cpus, 95),
      cpuMax: cpus[cpus.length - 1],
      wsFirstKb: g.wsFirst,
      wsLastKb: g.wsLast,
      wsDeltaKb: g.wsLast - g.wsFirst,
      wsMaxKb: g.wsMax,
      handlesLast: g.handlesLast,
      firstTs: g.firstTs,
      lastTs: g.lastTs,
      spanSec: Math.round((g.lastTs - g.firstTs) / 100) / 10,
    })
  }
  groups.sort((a, b) => b.cpuMax - a.cpuMax)
  hitRows.sort((a, b) => a.ts - b.ts)

  return {
    ok: true,
    dir: dirLabel,
    /** 实际参与扫描的目录（多目录检索时前端/工具要能说清查了哪些地方） */
    dirs,
    window: { since: from, until: to, sinceText: new Date(from).toISOString(), untilText: new Date(to).toISOString() },
    files: names.length,
    scanned: scanned.length,
    truncatedScan: names.length > scanned.length,
    matchedRows,
    groupCount: groups.length,
    groups,
    rows: hitRows,
    rowsTruncated: matchedRows > hitRows.length,
    /** true = 这次查询撞到 32MB 读取预算，部分文件只读了尾部（大日志的早期样本可能缺席） */
    bytesBudgetExceeded: truncated,
    readBudgetBytes: READ_BUDGET_BYTES,
  }
}
