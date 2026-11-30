// @ts-check
/**
 * dsh-perf / lib/leakdetect.js —— 泄漏判定（纯函数，离线可测）。
 *
 * 为什么要有它：`perf_series` 只能画曲线，判"这算不算泄漏"全靠人眼看斜率 ——
 * 而这次 perfcore 的泄漏正是这种形态：句柄每分钟 +100、内存每分钟 +3MB，肉眼在图上要跑一小时才看得出来。
 * 这里把判定做成可复现的算法：最小二乘斜率 + R²（拟合可信度）+ 绝对增量，三者一起看。
 *
 * 三条经验（都来自 2026-12-01 的实测）：
 *   · 只看斜率会被锯齿骗（GC/重开/采样抖动）→ 必须同时要求 R²
 *   · 只看绝对增量会漏缓漏（2MB/min 跑一小时才 120MB）→ 必须按分钟归一
 *   · 点太少不能判（< 6 点或跨度 < 2 分钟一律 insufficient），否则一次抖动就被判成泄漏
 */

/** 默认阈值：RSS 1 MB/分钟、句柄 30 个/分钟、R² 0.8、至少 6 点 / 120 秒。 */
export const LEAK_DEFAULTS = {
  minPoints: 6,
  minSpanSec: 120,
  rssMbPerMin: 1.0,
  handlesPerMin: 30,
  minR2: 0.8,
  /** 预测用上限：RSS 4 GB、句柄 2 万（只给"还有多久"的参照，不影响判定） */
  limitMb: 4096,
  limitHandles: 20000,
}

/**
 * 最小二乘拟合 y = slope*x + intercept。
 * @param {number[]} xs
 * @param {number[]} ys
 * @returns {{ slope: number, intercept: number, r2: number, n: number }}
 */
export function fitLine(xs, ys) {
  const n = Math.min(Array.isArray(xs) ? xs.length : 0, Array.isArray(ys) ? ys.length : 0)
  if (n < 2) return { slope: 0, intercept: n === 1 ? Number(ys[0]) || 0 : 0, r2: 0, n }
  let sx = 0
  let sy = 0
  let sxx = 0
  let sxy = 0
  let syy = 0
  for (let i = 0; i < n; i += 1) {
    const x = Number(xs[i]) || 0
    const y = Number(ys[i]) || 0
    sx += x
    sy += y
    sxx += x * x
    sxy += x * y
    syy += y * y
  }
  const denom = n * sxx - sx * sx
  if (denom === 0) return { slope: 0, intercept: sy / n, r2: 0, n }
  const slope = (n * sxy - sx * sy) / denom
  const intercept = (sy - slope * sx) / n
  const ssTot = syy - (sy * sy) / n
  let ssRes = 0
  for (let i = 0; i < n; i += 1) {
    const d = (Number(ys[i]) || 0) - (slope * (Number(xs[i]) || 0) + intercept)
    ssRes += d * d
  }
  // ssTot === 0 = 全程一条水平线（没有变化），按"完美拟合一条零斜率"处理
  const r2 = ssTot <= 1e-12 ? 1 : Math.max(0, 1 - ssRes / ssTot)
  return { slope, intercept, r2, n }
}

/**
 * 判定一组采样是不是泄漏。
 *
 * @param {{ts:number, rssMb?:number, handles?:number}[]} series 按时间升序
 * @param {Partial<typeof LEAK_DEFAULTS> & {limitMb?:number, limitHandles?:number}} [opts]
 * @returns {{
 *   verdict:'leaking'|'suspicious'|'stable'|'insufficient',
 *   reasons:string[],
 *   points:number, spanSec:number,
 *   rssSlopePerMin:number, rssR2:number, rssDeltaMb:number,
 *   handlesSlopePerMin:number, handlesR2:number, handlesDelta:number,
 *   etaRssMin:number|null, etaHandlesMin:number|null
 * }}
 */
export function judgeLeak(series, opts) {
  const o = Object.assign({}, LEAK_DEFAULTS, opts || {})
  const rows = Array.isArray(series)
    ? series.filter((r) => r && Number.isFinite(Number(r.ts))).slice().sort((a, b) => Number(a.ts) - Number(b.ts))
    : []
  const out = {
    verdict: 'insufficient',
    reasons: [],
    points: rows.length,
    spanSec: 0,
    rssSlopePerMin: 0,
    rssR2: 0,
    rssDeltaMb: 0,
    handlesSlopePerMin: 0,
    handlesR2: 0,
    handlesDelta: 0,
    etaRssMin: null,
    etaHandlesMin: null,
  }
  if (rows.length === 0) {
    out.reasons.push('没有采样点')
    return out
  }
  const t0 = Number(rows[0].ts)
  const spanSec = Math.max(0, Math.round((Number(rows[rows.length - 1].ts) - t0) / 1000))
  out.spanSec = spanSec
  if (rows.length < o.minPoints || spanSec < o.minSpanSec) {
    out.reasons.push('样本不足：' + rows.length + ' 点 / ' + spanSec + 's（要求 ≥' + o.minPoints + ' 点且 ≥' + o.minSpanSec + 's）')
    return out
  }

  // 横轴用分钟，斜率天然是「每分钟」
  const xs = rows.map((r) => (Number(r.ts) - t0) / 60000)
  const hasRss = rows.some((r) => Number.isFinite(Number(r.rssMb)))
  const hasHnd = rows.some((r) => Number.isFinite(Number(r.handles)))

  if (hasRss) {
    const ys = rows.map((r) => Number(r.rssMb) || 0)
    const fit = fitLine(xs, ys)
    out.rssSlopePerMin = Math.round(fit.slope * 100) / 100
    out.rssR2 = Math.round(fit.r2 * 1000) / 1000
    out.rssDeltaMb = Math.round((ys[ys.length - 1] - ys[0]) * 10) / 10
    const limit = Number(o.limitMb)
    if (fit.slope > 0 && Number.isFinite(limit) && limit > ys[ys.length - 1]) {
      out.etaRssMin = Math.round((limit - ys[ys.length - 1]) / fit.slope)
    }
  }
  if (hasHnd) {
    const ys = rows.map((r) => Number(r.handles) || 0)
    const fit = fitLine(xs, ys)
    out.handlesSlopePerMin = Math.round(fit.slope * 10) / 10
    out.handlesR2 = Math.round(fit.r2 * 1000) / 1000
    out.handlesDelta = Math.round(ys[ys.length - 1] - ys[0])
    const limit = Number(o.limitHandles)
    if (fit.slope > 0 && Number.isFinite(limit) && limit > ys[ys.length - 1]) {
      out.etaHandlesMin = Math.round((limit - ys[ys.length - 1]) / fit.slope)
    }
  }

  const rssLeak = out.rssSlopePerMin >= o.rssMbPerMin && out.rssR2 >= o.minR2
  const hndLeak = out.handlesSlopePerMin >= o.handlesPerMin && out.handlesR2 >= o.minR2
  const rssSusp = out.rssSlopePerMin >= o.rssMbPerMin && out.rssR2 >= 0.4
  const hndSusp = out.handlesSlopePerMin >= o.handlesPerMin && out.handlesR2 >= 0.4

  if (rssLeak || hndLeak) {
    out.verdict = 'leaking'
    if (rssLeak) out.reasons.push('内存 ' + out.rssSlopePerMin + ' MB/分钟（R²=' + out.rssR2 + '）')
    if (hndLeak) out.reasons.push('句柄 ' + out.handlesSlopePerMin + ' 个/分钟（R²=' + out.handlesR2 + '）')
    return out
  }
  if (rssSusp || hndSusp) {
    out.verdict = 'suspicious'
    out.reasons.push('有上升趋势但拟合不稳（R² 低于 ' + o.minR2 + '），可能是锯齿/重开造成的假象')
    return out
  }
  out.verdict = 'stable'
  out.reasons.push('未见持续上升（内存 ' + out.rssSlopePerMin + ' MB/分钟，句柄 ' + out.handlesSlopePerMin + ' 个/分钟）')
  return out
}
