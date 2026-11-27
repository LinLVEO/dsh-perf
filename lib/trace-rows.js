/**
 * dsh-perf / lib/trace-rows.js -- pure helpers for trace parsing and statistics.
 *
 * Extracted from host.js so they can be tested offline (scripts/selftest.mjs)
 * without booting the harness. No fs, no timers, no cordis context here:
 * every function takes plain data and returns plain data.
 *
 * CSV contract (what host.js writes and what these readers accept):
 *
 *   # label=<label>              optional
 *   # match=<match>
 *   # range=<iso> ~ <iso>
 *   # interval_ms=<n> samples=<n>
 *   ts,iso,pid,name,cpu_pct,ws_kb,priv_kb,handles,threads
 *   1795..,2026-11-27T10:33:12Z,1420,DeepSeek Harness.exe,41,835232,760000,1090,25
 *
 * JSONL contract: one object per line, optional {"meta":...} lines, rows have pid.
 */

export function round1(v) {
  return Math.round(v * 10) / 10
}

export function pctOf(sortedAsc, p) {
  if (sortedAsc.length === 0) return 0
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1))
  return sortedAsc[i]
}

/** Parse trace text (CSV or JSONL) into row objects. Malformed lines are skipped. */
export function readTraceRows(text) {
  const rows = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.charAt(0) === '#') continue
    if (line.charAt(0) === '{') {
      try {
        const o = JSON.parse(line)
        if (o && o.pid !== undefined && o.pid !== null) {
          rows.push({
            ts: Number(o.ts) || 0,
            pid: Number(o.pid),
            name: String(o.name === undefined ? '' : o.name),
            cpu: Number(o.cpu) || 0,
            wsKb: Number(o.wsKb) || 0,
            privKb: Number(o.privKb) || 0,
            handles: Number(o.handles) || 0,
            threads: Number(o.threads) || 0,
          })
        }
      } catch (error) { /* meta lines or broken json: skip */ }
      continue
    }
    if (line.indexOf('ts,iso,') === 0) continue
    const c = line.split(',')
    if (c.length < 9) continue
    const ts = Number(c[0])
    if (!isFinite(ts) || ts <= 0) continue
    rows.push({
      ts,
      pid: Number(c[2]),
      name: c[3],
      cpu: Number(c[4]) || 0,
      wsKb: Number(c[5]) || 0,
      privKb: Number(c[6]) || 0,
      handles: Number(c[7]) || 0,
      threads: Number(c[8]) || 0,
    })
  }
  return rows
}

/** Statistics for ONE process (rows must all belong to the same pid). */
export function summarizeRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const cpus = rows.map((r) => r.cpu).slice().sort((a, b) => a - b)
  const ws = rows.map((r) => r.wsKb)
  const hd = rows.map((r) => r.handles)
  let sum = 0
  let wsMax = 0
  for (const v of cpus) sum += v
  for (const v of ws) if (v > wsMax) wsMax = v
  return {
    samples: rows.length,
    durMs: rows[rows.length - 1].ts - rows[0].ts,
    cpuMin: round1(cpus[0]),
    cpuAvg: round1(sum / cpus.length),
    cpuP50: round1(pctOf(cpus, 50)),
    cpuP95: round1(pctOf(cpus, 95)),
    cpuMax: round1(cpus[cpus.length - 1]),
    wsFirstKb: ws[0],
    wsLastKb: ws[ws.length - 1],
    wsDeltaKb: ws[ws.length - 1] - ws[0],
    wsMaxKb: wsMax,
    handlesFirst: hd[0],
    handlesLast: hd[hd.length - 1],
    handlesDelta: hd[hd.length - 1] - hd[0],
  }
}

/**
 * Group rows by pid, then sort by memory peak descending.
 * Why grouping is mandatory: one process name often covers several OS processes
 * (DeepSeek Harness has main/renderer/GPU/utility). Mixing them makes
 * "first -> last" span different processes and yields nonsense deltas.
 */
export function summarizeGroups(rows) {
  const map = new Map()
  for (const r of rows) {
    if (!map.has(r.pid)) map.set(r.pid, [])
    map.get(r.pid).push(r)
  }
  const out = []
  for (const [pid, arr] of map) {
    const stat = summarizeRows(arr)
    if (stat === null) continue
    out.push({ pid, name: arr[0].name, stat })
  }
  out.sort((a, b) => b.stat.wsMaxKb - a.stat.wsMaxKb)
  return out
}

/** Filter a process list by name substring (case-insensitive) or pid prefix. */
export function pickTargets(list, match) {
  const m = String(match === undefined || match === null ? '' : match).trim().toLowerCase()
  if (m === '') return []
  const arr = Array.isArray(list) ? list : []
  if (/^\d+$/.test(m)) {
    const pid = Number(m)
    return arr.filter((p) => Number(p.pid) === pid)
  }
  return arr.filter((p) => String(p.name === undefined ? '' : p.name).toLowerCase().indexOf(m) >= 0)
}
